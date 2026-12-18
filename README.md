# What Am I?

Next.js web app which, at its core, fixes an annoying issue in Spotify where "duplicates" aren't properly recognized. There could be the same song but in a different (e.g. deluxe) album by the same artist, and the song will not be flagged as a duplicate. So I personally did not like this and so made a very simple app initially to just "clean" out a playlist by removing all real duplicates. Then added more functionality. Now we're here.

Note that due to an api update from Spotify, developer apps such as this one can no longer be used by other users unless manually whitelisted by their creator. So if you want to use this, just set it up yourself (easy nowadays). Asking me to whitelist you won't help: my instance only lets my own account sign in. Instructions below.

## Run it locally

No database or hosting required. Listen history saves to a local SQLite file so all you
need is a (free) Spotify developer app, made from an account with Spotify Premium (Spotify
requires the app's owner to have Premium for the app to work).

1. **Make a Spotify app** at https://developer.spotify.com/dashboard, and add this Redirect
   URI to it: `http://127.0.0.1:3000/api/auth/callback/spotify`. Copy the Client ID + Secret.
2. **Install + configure:**
   ```bash
   npm install
   npm run setup     # creates .env.local and generates AUTH_SECRET and OWNER_UID for you
   ```
   Then paste your Spotify **Client ID** and **Secret** into `.env.local`, and set
   `SPOTIFY_OWNER_ID` to your Spotify user id: the last part of your Spotify profile URL,
   `https://open.spotify.com/user/<id>`. Only that account may sign in, and every sign-in is
   refused until it is set. Those three are all you must fill in for local use. Everything else
   is optional (see comments).
3. **Run it:** `npm run dev`, open http://127.0.0.1:3000, sign in with Spotify.

> Use `127.0.0.1`, not `localhost` — Spotify rejects `localhost` redirect URIs (the app
> bounces you to `127.0.0.1` automatically if you land on `localhost`).

## Deploy (optional)

Only needed if you want an always-on instance that keeps syncing your history while the app is
closed. A hosted instance adds a persistent DB + a scheduler.

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/remtbkv/lazy-boy&env=AUTH_SECRET,OWNER_UID,SPOTIFY_OWNER_ID,SPOTIFY_CLIENT_ID,SPOTIFY_CLIENT_SECRET,AUTH_URL,TURSO_DATABASE_URL,TURSO_AUTH_TOKEN,CRON_SECRET&envDescription=See%20.env.example%20for%20what%20each%20value%20is)

1. **Database** — create a [Turso](https://turso.tech) (libSQL) DB and set `TURSO_DATABASE_URL`
   (`turso db show <name> --url`; use the URL's `https://` form, since `libsql://` means
   websockets, which skip the store fetch — `.env.example`) and `TURSO_AUTH_TOKEN` (`turso db tokens create <name>`). Get the CLI to run these comands or just find it somewhere in the site.
   Then provision the new, empty database once, since the app refuses a remote database without
   its schema and `meta` keys (`src/lib/db.ts`, code `unprovisioned`):
   `TURSO_AUTH_TOKEN=<token> node --env-file=.env.local scripts/provision-store.mjs --user <OWNER_UID> --db <TURSO_DATABASE_URL> --apply`
   (`OWNER_UID` is the one `npm run setup` wrote into `.env.local`, the same value step 2 puts
   in Vercel; `--dry-run` in place of `--apply` shows what it would write). It refuses a
   database that already holds data, and a second run changes nothing.
2. **Vercel env** — set `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET`, `AUTH_SECRET`, `OWNER_UID` (the value `npm run setup` wrote into `.env.local`, or a new one from the one-liner in `.env.example`; without it every sign-in is refused), `SPOTIFY_OWNER_ID` (your Spotify user id, as in local step 2; without it every sign-in on a new install is refused), the two Turso vars, `CRON_SECRET`
   (`openssl rand -base64 32`), and `AUTH_URL` = your deployed origin (e.g.
   `https://<project-name>.vercel.app`).
3. **Spotify** — add `https://<your-domain>/api/auth/callback/spotify` as a Redirect URI.
4. **Keep history current while closed** — point a pinger at `/api/cron/sync` so your
   history keeps syncing when the app isn't open: a systemd timer on an always-on machine
   (this deployment uses one on the Zenbook) or a free [cron-job.org](https://cron-job.org)
   job, every 2 minutes — method GET, one header `Authorization: Bearer <CRON_SECRET>`
   (same value as in Vercel). For a third-party pinger such as cron-job.org, set
   `CRON_SECRET_EXT` in Vercel and send that instead: it opens only `/api/cron/sync` and
   `/api/cron/health`, so the service never holds the key to the other cron routes (this
   deployment does this). The URL is your deployed origin + `/api/cron/sync`. With neither
   `CRON_SECRET` nor `CRON_SECRET_EXT` set, the endpoint stays closed. When you rotate the secret, update the pinger too
   (`docs/SECURITY.md` lists every copy). Claude can set this up for you :)

For full `AUTH_URL` / redirect-URI details, see `.env.example` and the comment over `CALLBACK_URL` in `src/lib/auth.ts`; for token coordination, `docs/ARCHITECTURE.md`; for the traps behind them, `docs/GOTCHAS.md`.

## Features

- Clean playlist (strip out songs already saved elsewhere)
- Merge and subtract playlists
- Find a song or artist across your playlists, with last-played info included
- Resume a playlist where you last left off
- Save your current queue 
- Compare another user's playlists (savable song diff; in the service layer, not yet in the app)
- Listening history (per-day + all-time, searchable)
- Flag repeat copies of a song inside a playlist

See `docs/FEATURES.md`.

## For AI

- `CLAUDE.md` — project context, rules, Next 16 gotchas. **Read first.**
- `AGENTS.md` — working loop, personas, Next 16 API deltas.
- `docs/ARCHITECTURE.md` — layers, auth/token coordination, background tasks, data/caching.
- `docs/GOTCHAS.md` — hard-won traps (Base UI, Spotify API changes, per-instance state). **Read before debugging.**
- `docs/FEATURES.md` — exact behavior/algorithms (the product value).
- `docs/CONVENTIONS.md` — theme palette + code style.
- `docs/SECURITY.md` — token handling + pre-production checklist.
- `docs/ROADMAP.md` — prioritized backlog (from the prototype's `future.txt`).

Each of the `docs/*.md` files listed above ends with a **Related** line linking some of the others (each links `docs/ARCHITECTURE.md`, which links them all), so you can follow the chain
from whichever one you land in.

## Stack

Next.js 16 (App Router) · TypeScript · Tailwind v4 · shadcn/ui · Auth.js v5 (Spotify).
