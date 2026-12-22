import 'dotenv/config'
import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import cookieParser from 'cookie-parser'
import { rateLimit } from 'express-rate-limit'
import pg from 'pg'

const { DATABASE_URL, BLIZZARD_CLIENT_ID, BLIZZARD_CLIENT_SECRET, TOKEN_ENCRYPTION_KEY } = process.env
const region = process.env.BLIZZARD_REGION || 'us'
const appUrl = new URL(process.env.APP_URL || 'http://localhost:5173')
const key = Buffer.from(TOKEN_ENCRYPTION_KEY || '', 'base64')
if (!DATABASE_URL || !BLIZZARD_CLIENT_ID || !BLIZZARD_CLIENT_SECRET || key.length !== 32 ||
    !['us', 'eu', 'kr', 'tw'].includes(region) || !['http:', 'https:'].includes(appUrl.protocol) ||
    (appUrl.protocol !== 'https:' && (process.env.NODE_ENV === 'production' || !['localhost', '127.0.0.1'].includes(appUrl.hostname))) ||
    appUrl.origin !== appUrl.href.replace(/\/$/, '')) {
  throw new Error('Check DATABASE_URL, Blizzard credentials, region, APP_URL, and the 32-byte TOKEN_ENCRYPTION_KEY')
}

const pool = new pg.Pool({ connectionString: DATABASE_URL })
await pool.query(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, battletag TEXT NOT NULL, token TEXT NOT NULL,
    token_expires_at TIMESTAMPTZ NOT NULL, profiles_refreshed_at TIMESTAMPTZ
  );
  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL
  );
  CREATE TABLE IF NOT EXISTS characters (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, id TEXT NOT NULL,
    name TEXT NOT NULL, realm TEXT NOT NULL, realm_slug TEXT NOT NULL,
    class_name TEXT NOT NULL DEFAULT '', level INTEGER, active BOOLEAN NOT NULL DEFAULT TRUE,
    PRIMARY KEY (user_id, id)
  );
  CREATE TABLE IF NOT EXISTS cooldowns (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, user_id TEXT NOT NULL,
    character_id TEXT NOT NULL, name TEXT NOT NULL, started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ends_at TIMESTAMPTZ NOT NULL,
    FOREIGN KEY (user_id, character_id) REFERENCES characters(user_id, id) ON DELETE CASCADE
  );
`)

const app = express()
app.disable('x-powered-by')
if (process.env.TRUST_PROXY === '1') app.set('trust proxy', 1)
app.use(rateLimit({ windowMs: 60 * 1000, limit: 600, standardHeaders: true, legacyHeaders: false }))
app.use('/api/auth', rateLimit({ windowMs: 15 * 60 * 1000, limit: 50, standardHeaders: true, legacyHeaders: false }))
app.use(express.json({ limit: '16kb' }))
app.use(cookieParser())
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store')
  next()
})
const cookieOptions = { httpOnly: true, sameSite: 'lax', secure: appUrl.protocol === 'https:', path: '/' }
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex')
const random = () => crypto.randomBytes(32).toString('base64url')

function encrypt(value) {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64')
}

function decrypt(value) {
  const bytes = Buffer.from(value, 'base64')
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
  decipher.setAuthTag(bytes.subarray(12, 28))
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8')
}

const oauthBase = `https://${region}.battle.net/oauth`
const apiBase = `https://${region}.api.blizzard.com`
const callbackUrl = `${appUrl.origin}/api/auth/callback`
const basicAuth = `Basic ${Buffer.from(`${BLIZZARD_CLIENT_ID}:${BLIZZARD_CLIENT_SECRET}`).toString('base64')}`

async function blizzardJson(url, options = {}) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(15000) })
  if (!response.ok) throw new Error(`Blizzard request failed (${response.status})`)
  return response.json()
}

async function exchangeToken(params) {
  return blizzardJson(`${oauthBase}/token`, {
    method: 'POST',
    headers: { Authorization: basicAuth, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  })
}

async function accountCharacters(token) {
  const data = await blizzardJson(`${apiBase}/profile/user/wow?namespace=profile-${region}`, {
    headers: { Authorization: 'Bearer' + ' ' + token },
  })
  return (data.wow_accounts || []).flatMap((account) => account.characters || [])
}

async function saveCharacters(userId, characters) {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    await client.query('UPDATE characters SET active = FALSE WHERE user_id = $1', [userId])
    for (const character of characters) {
      if (!character.id || !character.name || !character.realm?.slug || !character.realm?.name) continue
      await client.query(`
        INSERT INTO characters (user_id, id, name, realm, realm_slug, class_name, level, active)
        VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE)
        ON CONFLICT (user_id, id) DO UPDATE SET name = EXCLUDED.name, realm = EXCLUDED.realm,
          realm_slug = EXCLUDED.realm_slug, class_name = EXCLUDED.class_name, level = EXCLUDED.level, active = TRUE
      `, [userId, String(character.id), character.name, character.realm.name, character.realm.slug,
        character.playable_class?.name || '', character.level || null])
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

// Public character profiles can be refreshed with an application token, without the user's token.
async function refreshProfiles(userId) {
  const { rows } = await pool.query('SELECT * FROM characters WHERE user_id = $1 AND active = TRUE', [userId])
  if (!rows.length) return
  const token = await exchangeToken({ grant_type: 'client_credentials' })
  for (const character of rows) {
    try {
      const realm = encodeURIComponent(character.realm_slug)
      const name = encodeURIComponent(character.name.toLowerCase())
      const profile = await blizzardJson(`${apiBase}/profile/wow/character/${realm}/${name}?namespace=profile-${region}`, {
        headers: { Authorization: 'Bearer' + ' ' + token.access_token },
      })
      await pool.query('UPDATE characters SET level = $1, class_name = $2 WHERE user_id = $3 AND id = $4',
        [profile.level || character.level, profile.character_class?.name || character.class_name, userId, character.id])
    } catch { /* A character may not have a public profile. */ }
  }
  await pool.query('UPDATE users SET profiles_refreshed_at = NOW() WHERE id = $1', [userId])
}

const profileRefreshes = new Map()
function scheduleProfileRefresh(user) {
  if (user.profiles_refreshed_at && Date.now() - new Date(user.profiles_refreshed_at).getTime() < 6 * 60 * 60 * 1000) return
  const lastAttempt = profileRefreshes.get(user.id)
  if (lastAttempt && (lastAttempt.running || Date.now() - lastAttempt.time < 5 * 60 * 1000)) return
  const attempt = { running: true, time: Date.now() }
  profileRefreshes.set(user.id, attempt)
  refreshProfiles(user.id).catch((error) => console.error('Profile refresh failed:', error.message))
    .finally(() => {
      attempt.running = false
      setTimeout(() => {
        if (profileRefreshes.get(user.id) === attempt) profileRefreshes.delete(user.id)
      }, 5 * 60 * 1000).unref()
    })
}

app.get('/api/auth/login', (req, res) => {
  const state = random()
  res.cookie('oauth_state', state, {
    httpOnly: true, sameSite: 'lax', secure: appUrl.protocol === 'https:', path: '/', maxAge: 10 * 60 * 1000,
  })
  const params = new URLSearchParams({
    client_id: BLIZZARD_CLIENT_ID, redirect_uri: callbackUrl,
    response_type: 'code', scope: 'wow.profile', state,
  })
  res.redirect(`${oauthBase}/authorize?${params}`)
})

app.get('/api/auth/callback', async (req, res) => {
  const state = req.cookies.oauth_state
  res.clearCookie('oauth_state', cookieOptions)
  if (typeof state !== 'string' || typeof req.query.state !== 'string' ||
      typeof req.query.code !== 'string' || !/^[\w-]{43}$/.test(state) ||
      !/^[\w-]{43}$/.test(req.query.state) ||
      !crypto.timingSafeEqual(Buffer.from(state), Buffer.from(req.query.state))) {
    return res.redirect('/?auth=failed')
  }
  try {
    const token = await exchangeToken({ grant_type: 'authorization_code', code: req.query.code, redirect_uri: callbackUrl })
    const identity = await blizzardJson(`${oauthBase}/userinfo`, { headers: { Authorization: 'Bearer' + ' ' + token.access_token } })
    const userId = String(identity.sub || identity.id || '')
    if (!userId || !token.access_token || !Number.isFinite(token.expires_in)) throw new Error('Invalid OAuth response')
    const characters = await accountCharacters(token.access_token)
    await pool.query(`
      INSERT INTO users (id, battletag, token, token_expires_at) VALUES ($1, $2, $3, $4)
      ON CONFLICT (id) DO UPDATE SET battletag = EXCLUDED.battletag, token = EXCLUDED.token,
        token_expires_at = EXCLUDED.token_expires_at
    `, [userId, identity.battletag || 'Battle.net account', encrypt(token.access_token),
      new Date(Date.now() + token.expires_in * 1000)])
    await saveCharacters(userId, characters)
    const session = random()
    await pool.query("INSERT INTO sessions (id, user_id, expires_at) VALUES ($1, $2, NOW() + INTERVAL '30 days')", [hash(session), userId])
    res.cookie('session', session, { ...cookieOptions, maxAge: 30 * 24 * 60 * 60 * 1000 })
    res.redirect('/')
  } catch (error) {
    console.error('Battle.net login failed:', error.message)
    res.redirect('/?auth=failed')
  }
})

app.use('/api', async (req, res, next) => {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && req.get('origin') !== appUrl.origin) {
    return res.status(403).json({ error: 'Invalid request origin' })
  }
  if (req.method === 'POST' && req.path === '/logout') {
    if (typeof req.cookies.session === 'string') {
      await pool.query('DELETE FROM sessions WHERE id = $1', [hash(req.cookies.session)])
    }
    res.clearCookie('session', cookieOptions)
    return res.sendStatus(204)
  }
  if (typeof req.cookies.session !== 'string') return res.status(401).json({ error: 'Please log in' })
  const { rows } = await pool.query(`
    SELECT users.* FROM sessions JOIN users ON sessions.user_id = users.id
    WHERE sessions.id = $1 AND sessions.expires_at > NOW()
  `, [hash(req.cookies.session)])
  if (!rows.length) return res.status(401).json({ error: 'Please log in' })
  req.user = rows[0]
  next()
})

app.get('/api/me', async (req, res) => {
  const expired = new Date(req.user.token_expires_at).getTime() <= Date.now()
  res.json({ battletag: req.user.battletag, reconnect: expired })
})

app.post('/api/characters/sync', async (req, res) => {
  if (new Date(req.user.token_expires_at).getTime() <= Date.now()) {
    return res.status(401).json({ error: 'Battle.net authorization expired. Reconnect your account.' })
  }
  try {
    await saveCharacters(req.user.id, await accountCharacters(decrypt(req.user.token)))
    res.sendStatus(204)
  } catch (error) {
    console.error('Character sync failed:', error.message)
    res.status(502).json({ error: 'Could not refresh characters. Try reconnecting Battle.net.' })
  }
})

app.get('/api/characters', async (req, res) => {
  scheduleProfileRefresh(req.user)
  const characters = await pool.query('SELECT id, name, realm, class_name, level FROM characters WHERE user_id = $1 AND active = TRUE ORDER BY lower(realm), lower(name)', [req.user.id])
  const cooldowns = await pool.query('SELECT id::text, character_id, name, started_at, ends_at FROM cooldowns WHERE user_id = $1 ORDER BY ends_at', [req.user.id])
  res.json({ characters: characters.rows, cooldowns: cooldowns.rows })
})

app.post('/api/characters/:id/cooldowns', async (req, res) => {
  const { name, durationSeconds } = req.body || {}
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 120 ||
      !Number.isInteger(durationSeconds) || durationSeconds < 1 || durationSeconds > 365 * 24 * 60 * 60) {
    return res.status(400).json({ error: 'Enter a name and a duration between 1 second and 365 days.' })
  }
  const { rows } = await pool.query(`
    INSERT INTO cooldowns (user_id, character_id, name, ends_at)
    SELECT $1, id, $3, NOW() + ($4 * INTERVAL '1 second') FROM characters
    WHERE user_id = $1 AND id = $2 AND active = TRUE
    RETURNING id::text, character_id, name, started_at, ends_at
  `, [req.user.id, req.params.id, name.trim(), durationSeconds])
  if (!rows.length) return res.status(404).json({ error: 'Character not found' })
  res.status(201).json(rows[0])
})

app.delete('/api/cooldowns/:id', async (req, res) => {
  if (!/^\d{1,18}$/.test(req.params.id)) return res.status(404).json({ error: 'Cooldown not found' })
  const result = await pool.query('DELETE FROM cooldowns WHERE id = $1 AND user_id = $2', [req.params.id, req.user.id])
  if (!result.rowCount) return res.status(404).json({ error: 'Cooldown not found' })
  res.sendStatus(204)
})

const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist')
app.use(express.static(dist))
app.use((req, res) => {
  if (req.method === 'GET' && !req.path.startsWith('/api/')) return res.sendFile(path.join(dist, 'index.html'))
  res.sendStatus(404)
})
app.use((error, req, res, _next) => {
  if (error.status >= 400 && error.status < 500) return res.status(error.status).json({ error: 'Invalid request.' })
  console.error(error.message)
  res.status(500).json({ error: 'Something went wrong.' })
})

app.listen(process.env.PORT || 3001, () => console.log(`Server listening on port ${process.env.PORT || 3001}`))
