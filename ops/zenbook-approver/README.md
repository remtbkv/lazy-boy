# The Zenbook's approver

A friend asks to join on /join with their name and the e-mail of their Spotify account. The
approver, a systemd user timer on the Zenbook, takes the request from there to the friend's Connect
button. Rem's only part is replying "ok" or "no" to one e-mail.

| file | what | lane |
|---|---|---|
| `approver.mjs` | one pass per run, under a lock file (the flow below) | 71778 |
| `mail.mjs` | `sendApprovalRequest`, `readDecisions`, and `sendNotice` for the block mail | 71777 |
| `spotify-allowlist.mjs` | `list`, `add`, `remove` on the Spotify app's User Management (Playwright, headless) | 71775 |
| `fakes/` | in-memory stand-ins for the admin API (over HTTP), the mailbox and the allowlist; `approver.mjs --fake` | 71778 |
| `lazyboy-approver.{service,timer}` | odd minutes, every 2 min; `MemoryMax=800M`, `CPUQuota=50%`, `Nice=10` | 71778 |
| `install.sh`, `check-chromium.mjs`, `env.example`, `package.json` | the install (below) | 71778 |

Tests: `tests/lane71778-approver-loop.test.ts` (vitest, part of `npm test`).

## One pass

1. `GET /api/admin/requests?state=pending`. Each request without an approval mail yet gets one
   (`[LB-<id>]` in the subject); its messageId goes into `state.json`.
2. `readDecisions()`: Rem's authenticated replies. A reply counts only for a request still pending, so
   the first reply wins and a reply read again on a later pass changes nothing. "ok" POSTs `rem_ok`,
   "no" POSTs `reject`.
3. Requests in `allowlisted` get `approve`. Requests in `rem_ok` are added to User Management, then
   get `allowlisted` and `approve`. This step runs every pass while something is in flight and every
   30 minutes regardless (the sweep, which also retries `allowlist_blocked` requests and removes
   requests the API lists as `revoked` once it has that state).
4. A `BlockedError` or `FullError` from the add POSTs `allowlist_blocked`, mails Rem once what blocked
   (subject `Lazy Boy: allowlist blocked, request <id>`, no `[LB-` tag, so a reply to it is no
   decision), and stops every allowlist call until the block clears. Three unexpected driver errors
   in a row for one request count as a block.

The block clears when `spotify-state.json` is newer than it (Rem signed in again), when a removal frees
a seat (a full list), or by hand: `node ~/lazyboy-approver/app/approver.mjs --unblock`.

The app's request states are the truth; `state.json` only remembers what this side did. A pass that
dies anywhere is finished by the next one, and an add that may have happened is looked up in the list
before it is tried again. One gap stays: a crash between the SMTP send and the save of its messageId
mails Rem that request a second time. Logs name request ids only.

## On the Zenbook

```
~/lazyboy-approver/            0700
  env                          0600, KEY=VALUE (env.example); install.sh writes it empty
  spotify-state.json           the dashboard session (Playwright storageState), lane 71775
  state.json                   what the approver did (mails sent, the step an add reached, the block)
  approver.lock                held during a pass
  app/                         this directory, plus node_modules (playwright)
~/.cache/ms-playwright/        Playwright's Chromium, for this user only
~/.config/systemd/user/lazyboy-approver.{service,timer}
```

Install or update, from the Mac at the repo root:

```bash
rsync -a --exclude node_modules ops/zenbook-approver/ ubuntu:lazyboy-approver/app/
ssh ubuntu 'bash ~/lazyboy-approver/app/install.sh'
```

`install.sh` leaves the timer disabled. Once the env is filled, the session saved and the admin API
deployed: `systemctl --user enable --now lazyboy-approver.timer`. Its log:
`journalctl --user -u lazyboy-approver -n 50`. `node ~/lazyboy-approver/app/approver.mjs --dry-run`
prints what a pass would do without sending, POSTing, opening a browser or writing state.
