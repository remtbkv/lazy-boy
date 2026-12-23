# The Zenbook's approver

A friend asks to join on /join with their name and the e-mail of their Spotify account. The
approver, a systemd user timer on the Zenbook, takes the request from there to the friend's Connect
button. Rem's only part is replying "ok" or "no" to one e-mail.

**[Lane 71796, Dec 19: the default flow changed; the text below this note describes the e-mail
channel, which stays built and runs only under `APPROVAL_CHANNEL=email`.]** By default (lane 71780's
design section 7, Rem's rulings of 2:43 AM):

1. A friend asks on /join. The tick's reply to `~/lazyboy-cron/ping.sh` carries `"join":N` (requests
   waiting on Rem: pending, and allowlist_blocked) and `"robot":N` (rem_ok, allowlisted). ping.sh
   passes the reply to `on-ping.sh`, which runs `notify.sh count N` and, under `ALLOWLIST_MODE` robot,
   starts `lazyboy-approver.service`. No timer of its own and no poll of the app.
2. `notify.sh` posts "Lazy Boy: N request(s) to join" to `https://ntfy.sh/<~/lazyboy-approver/ntfy_topic>`
   when N rises, and once a day while it stays above zero; the push opens `<APP_URL>/admin/requests`.
   It carries no name and no e-mail.
3. Rem taps Approve on /admin/requests (or Added, after his own add in User Management, or Decline).
4. The approver adds an approved request in User Management (the driver lists before the add and
   waits for the row after it), then POSTs allowlisted and approve. Whenever the robot cannot add
   (a login or captcha page, a full list, `ALLOWLIST_MODE=manual`, or no `approver.mjs --verified`
   yet), each approved request moves to allowlist_blocked at once and Rem gets one push; the admin
   page then shows it for his own add and "Added".

The selector gate: the dashboard selectors are unchecked guesses (lane 71775), so the robot adds
nobody until Rem runs `node ~/lazyboy-approver/app/approver.mjs --list` with the saved login, sees
his current list, and runs `--verified` (writes `~/lazyboy-approver/allowlist-verified`).
`login-on-mac.mjs` (Rem runs it on the Mac) opens Playwright's Chromium for his sign-in, saves the
session and the browser's user agent (`spotify-ua.txt`, which the driver then launches with), copies
both to the Zenbook at mode 600 and runs `--list` there once.
`~/lazyboy-approver/` is never read by `ops/zenbook-backup/backup.py`, so `spotify-state.json` reaches
no backup. Tests: `tests/lane71796-approver-push.test.ts`.

| file | what | lane |
|---|---|---|
| `approver.mjs` | one pass per run, under a lock file (the flow below) | 71778 |
| `mail.mjs` | `sendApprovalRequest`, `readDecisions` (71777); `sendNotice` for the block and no-seat mails (71778) | 71777, 71778 |
| `spotify-allowlist.mjs` | `list`, `add`, `remove` on the Spotify app's User Management (Playwright, headless); `fake-dashboard.mjs` and `spotify-allowlist.test.mjs` test it | 71775 |
| `fakes/` | in-memory stand-ins for the admin API (over HTTP), the mailbox and the allowlist; `approver.mjs --fake` | 71778 |
| `lazyboy-approver.{service,timer}` | odd minutes, every 2 min; `MemoryMax=800M`, `CPUQuota=50%`, `Nice=10` | 71778 |
| `install.sh`, `check-chromium.mjs`, `env.example` | the install (below) | 71778 |
| `package.json`, `package-lock.json` | playwright, nodemailer, imapflow, mailparser, pinned | 71775, 71777, 71778 |

Tests: `tests/lane71778-approver-loop.test.ts`, `tests/lane71778-mail-notice.test.ts`,
`tests/lane71777-approver-mail.test.ts` (vitest, part of `npm test`); the driver's own
`node --test` here (`npm test` in this directory, after `npm ci`).

## One pass

1. `GET /api/admin/requests?state=pending`. Each request without an approval mail yet gets one
   (`[LB-<id>]` in the subject); its messageId goes into `state.json`.
2. `readDecisions({known})`, `known` = the pending requests mailed so far (no IMAP session when there
   are none): Rem's authenticated replies. A reply counts only for a request still pending, so the
   first reply wins and a reply read again on a later pass changes nothing. "ok" POSTs `rem_ok`,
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
  env                          0600, KEY=VALUE (env.example); install.sh writes it empty and later
                               appends, empty, any key the template gained
  spotify-state.json           the dashboard session (Playwright storageState), lane 71775
  state.json                   what the approver did (mails sent, the step an add reached, the block)
  approver.lock                held during a pass
  app/                         this directory, plus node_modules (npm ci from package-lock.json)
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
