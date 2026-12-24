# The tick worker on the Zenbook (design c, leased credentials)

Lane 71781 designed it (REPORT.md §4c, §6); lane 71797 built it. Once a minute the worker runs the
same `runTick` that `/api/cron/sync` runs on Vercel (src/lib/sync/tick.ts): the probes, the
harvests, the library rescans. Vercel keeps pages, actions, now-playing, the open tab's
`/api/sync`, the daily chores and the invalid_grant confirmation, and its cron route stays as the
worker's standby (src/lib/sync/handoff.ts): while the worker's `worker_at` stamp is under 5
minutes old the route stamps nothing and serves only users 3 or more minutes overdue; past 5
minutes it is the tick again. With cron-job.org pinging every 2 minutes no user waits 5 minutes
past their due time when the worker stops (tests/lane71797-takeover.test.ts).

## What the Zenbook holds

One secret, `TICK_SECRET`, in `~/lazyboy-tick/secret.env` (mode 600). It opens
`POST /api/cron/lease` (src/lib/tick-lease.ts) and nothing else; no cron secret opens the lease.
In memory only: a 2-hour Turso group token and the telemetry store's token (leased when the held
one has under 15 minutes left), and each user's current Spotify access token (leased when the held
one has under a minute left, or under 3 minutes before a tick). No refresh token, no `TOKEN_KEYS`,
no platform token. The worker refuses to start when any of those, or `CRON_SECRET`, sits in its
environment (worker.ts `FORBIDDEN_ENV`). Rotating `TICK_SECRET` on Vercel cuts it off at its next
lease; what it holds then lapses within 2 hours (store) and 1 hour (Spotify). Turso cannot revoke
one group token, so the 2 hours is the bound.

## Before it may claim anyone (71781 §4c rule 1)

Each tick first renews what is due from the lease. No tick, and no claim, when the lease fails
or refuses the secret, when the clock is over 5 s off Vercel's Date header, or when the last
Spotify call got no answer and a probe of api.spotify.com gets none either. A step that fails on
the worker's own network (no answer, a timeout, a lease that got none) releases its user unmoved
instead of backing them off (rule 2), so the standby sees them due within minutes.

## Build, check, install

On the Mac, from the repo root after `npm ci`:

    node ops/zenbook-tick/build.mjs                  # → ops/zenbook-tick/dist/worker.mjs
    node ops/zenbook-tick/dist/worker.mjs --dry-run  # the real tick against fakes; exit 0 = pass

The build fails if the bundle reaches Next, Auth.js, src/lib/auth.ts or the native libsql. On the
Zenbook (`ssh ubuntu`): `~/lazyboy-tick/` holds `worker.mjs`, `tick.env` (tick.env.example
filled in; addresses, no secret) and `secret.env`; the unit is
`~/.config/systemd/user/lazyboy-tick.service` (MemoryMax=600M, CPUQuota=30%, Nice=10).

## Enable (the deploy's step, after Vercel has TICK_SECRET and this build)

    systemctl --user daemon-reload
    systemctl --user enable --now lazyboy-tick.service
    journalctl --user -u lazyboy-tick -f     # one line a tick: codes and counts, no uid

The Zenbook's old pinger, `lazyboy-cron-sync.timer`, then only reaches the standby; disabling it
saves its Vercel calls (`systemctl --user disable --now lazyboy-cron-sync.timer`). cron-job.org
stays: it is the standby's clock when the Zenbook is down.
[Lane 72730: with the old pinger disabled, cron-job.org's pings are the only writer of app_meta
`friends_linking`, which this worker delivers held songs by. Ten minutes without one pauses
delivery, and since lane 72730 the daily sweep's expiry with it, and the 7 days resume where they
stopped (docs/FRIENDS.md §6 step 4). Keeping the timer enabled keeps a second writer.]

## Stop

    systemctl --user disable --now lazyboy-tick.service

Within 5 minutes Vercel's route serves everyone again.
