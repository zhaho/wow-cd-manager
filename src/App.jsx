import { useCallback, useEffect, useState } from 'react'
import './App.css'

async function api(url, options) {
  const response = await fetch(url, options)
  if (!response.ok) {
    const body = await response.json().catch(() => ({}))
    const error = new Error(body.error || 'Something went wrong.')
    error.status = response.status
    throw error
  }
  return response.status === 204 ? null : response.json()
}

function remainingTime(seconds) {
  if (seconds <= 0) return 'Ready'
  const days = Math.floor(seconds / 86400)
  const hours = Math.floor((seconds % 86400) / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const secs = seconds % 60
  return [days && `${days}d`, (days || hours) && `${hours}h`, (days || hours || minutes) && `${minutes}m`, `${secs}s`].filter(Boolean).join(' ')
}

function Cooldown({ cooldown, now, remove }) {
  const start = new Date(cooldown.started_at).getTime()
  const end = new Date(cooldown.ends_at).getTime()
  const currentTime = now || start
  const seconds = Math.max(0, Math.ceil((end - currentTime) / 1000))
  const width = Math.max(0, Math.min(100, (end - currentTime) / (end - start) * 100))
  return (
    <div className="cooldown">
      <div className="cooldown-heading">
        <strong>{cooldown.name}</strong>
        <span className={seconds ? 'time' : 'ready'}>{remainingTime(seconds)}</span>
        <button className="remove" type="button" onClick={() => remove(cooldown.id)} aria-label={`Remove ${cooldown.name}`}>×</button>
      </div>
      <div className="track" role="progressbar" aria-label={`${cooldown.name} time remaining`} aria-valuemin="0" aria-valuemax="100" aria-valuenow={Math.round(width)}>
        <div className="fill" style={{ width: `${width}%` }} />
      </div>
    </div>
  )
}

function Character({ character, cooldowns, now, add, remove }) {
  const [name, setName] = useState('')
  const [duration, setDuration] = useState('48')
  const [unit, setUnit] = useState('3600')
  const [busy, setBusy] = useState(false)

  async function submit(event) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    if (await add(character.id, name, Number(duration) * Number(unit))) setName('')
    setBusy(false)
  }

  return (
    <article className="character">
      <div className="character-heading">
        <div><h2>{character.name}</h2><p>{character.realm}</p></div>
        <span className="character-detail">{character.level ? `Level ${character.level}` : ''}{character.level && character.class_name ? ' · ' : ''}{character.class_name}</span>
      </div>
      {cooldowns.length > 0 && <div className="cooldowns">{cooldowns.map((cooldown) => <Cooldown key={cooldown.id} cooldown={cooldown} now={now} remove={remove} />)}</div>}
      <form className="add-form" onSubmit={submit}>
        <label className="sr-only" htmlFor={`name-${character.id}`}>Cooldown name for {character.name}</label>
        <input id={`name-${character.id}`} placeholder="e.g. Transmute: Arcanite" value={name} onChange={(event) => setName(event.target.value)} maxLength={120} required />
        <label className="sr-only" htmlFor={`duration-${character.id}`}>Duration</label>
        <input id={`duration-${character.id}`} className="duration" type="number" min="1" step="1" value={duration} onChange={(event) => setDuration(event.target.value)} required />
        <label className="sr-only" htmlFor={`unit-${character.id}`}>Duration unit</label>
        <select id={`unit-${character.id}`} value={unit} onChange={(event) => setUnit(event.target.value)}>
          <option value="60">Minutes</option><option value="3600">Hours</option><option value="86400">Days</option>
        </select>
        <button type="submit" disabled={busy}>Add</button>
      </form>
    </article>
  )
}

function App() {
  const [user, setUser] = useState(undefined)
  const [characters, setCharacters] = useState([])
  const [cooldowns, setCooldowns] = useState([])
  const [error, setError] = useState(new URLSearchParams(window.location.search).has('auth') ? 'Battle.net login failed or was cancelled. Please try again.' : '')
  const [busy, setBusy] = useState(false)
  const [now, setNow] = useState(0)

  const loadCharacters = useCallback(async () => {
    const data = await api('/api/characters')
    setCharacters(data.characters)
    setCooldowns(data.cooldowns)
  }, [])

  useEffect(() => {
    api('/api/me').then((currentUser) => {
      setUser(currentUser)
      return loadCharacters()
    }).catch((err) => {
      if (err.message === 'Please log in') setUser(null)
      else { setUser(null); setError(err.message) }
    })
    const timer = setInterval(() => setNow(Date.now()), 1000)
    const refresh = setInterval(() => loadCharacters().catch((err) => {
      if (err.status === 401) { setUser(null); setCharacters([]); setCooldowns([]) }
    }), 5 * 60 * 1000)
    return () => { clearInterval(timer); clearInterval(refresh) }
  }, [loadCharacters])

  function handleError(err) {
    if (err.message === 'Please log in') {
      setUser(null)
      setCharacters([])
      setCooldowns([])
    }
    setError(err.message)
  }

  async function add(characterId, name, durationSeconds) {
    setError('')
    try {
      const cooldown = await api(`/api/characters/${encodeURIComponent(characterId)}/cooldowns`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, durationSeconds }),
      })
      setCooldowns((current) => [...current, cooldown])
      return true
    } catch (err) { handleError(err); return false }
  }

  async function remove(id) {
    setError('')
    try {
      await api(`/api/cooldowns/${encodeURIComponent(id)}`, { method: 'DELETE' })
      setCooldowns((current) => current.filter((cooldown) => cooldown.id !== id))
    } catch (err) { handleError(err) }
  }

  async function sync() {
    setBusy(true)
    setError('')
    try { await api('/api/characters/sync', { method: 'POST' }); await loadCharacters() }
    catch (err) {
      if (err.status === 401 && err.message !== 'Please log in') setUser((current) => ({ ...current, reconnect: true }))
      handleError(err)
    }
    finally { setBusy(false) }
  }

  async function logout() {
    try { await api('/api/logout', { method: 'POST' }); setUser(null); setCharacters([]); setCooldowns([]) }
    catch (err) { handleError(err) }
  }

  return (
    <main>
      <header>
        <div><p className="eyebrow">WORLD OF WARCRAFT</p><h1>Cooldown Manager</h1><p className="subtitle">Your characters, ready when you are.</p></div>
        {user && <div className="account"><span>{user.battletag}</span><button className="secondary" onClick={logout}>Log out</button></div>}
      </header>
      {error && <div className="notice error" role="alert">{error}</div>}
      {user === undefined ? <p>Loading…</p> : !user ? (
        <section className="welcome">
          <h2>Keep track of every cooldown</h2>
          <p>Connect your Battle.net account to see your characters and track their cooldowns in one place.</p>
          <a className="button" href="/api/auth/login">Connect Battle.net</a>
        </section>
      ) : (
        <>
          {user.reconnect && <div className="notice">Your Battle.net authorization has expired. <a href="/api/auth/login">Reconnect</a> to refresh your character list.</div>}
          <div className="section-heading"><div><p className="eyebrow">YOUR ROSTER</p><h2>Characters <span className="count">{characters.length}</span></h2></div><button className="secondary" onClick={sync} disabled={busy}>{busy ? 'Refreshing…' : 'Refresh characters'}</button></div>
          {characters.length ? <div className="roster">{characters.map((character) => <Character key={character.id} character={character} cooldowns={cooldowns.filter((cooldown) => cooldown.character_id === character.id)} now={now} add={add} remove={remove} />)}</div> : <div className="empty">No characters found. Check your Battle.net region and refresh your character list.</div>}
        </>
      )}
    </main>
  )
}

export default App
