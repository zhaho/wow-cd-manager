# WoW Cooldown Manager

Track custom cooldowns for your World of Warcraft characters. Sign in with Battle.net, enter a cooldown name and duration on a character, and press Enter. Timers persist across sessions; remove them when no longer needed. Durations are entered manually and do not automatically synchronize with the game.

## Setup

Requires Node.js 20.19+ or 22.12+ and PostgreSQL. Create a database and a [Battle.net API client](https://develop.battle.net/access/clients). Register `http://localhost:5173/api/auth/callback` as its redirect URL for local development.

1. Copy `.env.example` to `.env`. Set `DATABASE_URL`, `BLIZZARD_CLIENT_ID`, `BLIZZARD_CLIENT_SECRET`, and `TOKEN_ENCRYPTION_KEY` (generate a unique 32-byte key with `openssl rand -base64 32`). Set `BLIZZARD_REGION` to `us`, `eu`, `kr`, or `tw` to match the account's character region.
2. Run `npm install` and `npm run dev`, then open `http://localhost:5173`.

The server creates its tables on startup. The database user needs permission to create tables. Back up the encryption key securely: changing it makes stored Battle.net tokens unreadable until users reconnect. Never commit `.env` or use the example settings for a public deployment.

For production, run `npm run build` and `npm start`. Set `APP_URL` to the public HTTPS origin (without a path), register `APP_URL/api/auth/callback` with Blizzard, and configure the database connection securely. The server listens on `PORT` (default 3001) and serves the built app. HTTPS termination must be configured by the deployment. Set `TRUST_PROXY=1` only when the server is directly behind one trusted reverse proxy that overwrites forwarded client IP headers, so rate limiting uses the client IP.

## Battle.net authorization

Each user authorizes the `wow.profile` scope. The server stores access tokens encrypted at rest and keeps the login session in an HTTP-only cookie. Character lists are retrieved using the user's token on login and when **Refresh characters** is clicked. When the token expires (typically about 24 hours), reconnect Battle.net to refresh the list; saved cooldowns remain available. While the app is open, public character details are refreshed periodically with an application token where Blizzard makes them available. Newly created or deleted characters require a character-list refresh.

`npm run lint` checks the source, and `npm run build` builds the client.
