# FRIENDS.md: linked friends, library compare, playlist diff, queue a song

Rem, Dec 22, 2026, 11:11 PM: "queuing songs for friends that are registered through our app, as well
as comparing libraries from them ... if it's going through the middleman of this app, then you can
compare libraries with friends who register for this app ... turn it into the proper functional
section." This file is the contract for the Friends page (branch `feat/friends`). Section 11 lists
what the adversarial review of the first draft found and what changed.

## 1. Why the old blocker does not apply

ROADMAP's "BLOCKER for all friend features" is about reading another account's data with *your own*
token: Spotify's Personal tier (development mode) answers 403. Every friend here is a Lazy Boy user:
their library is already in *their own* database (the cron's rescan, with *their* token), and their
queue can be written with *their own* grant (`user-modify-playback-state`, scopes.ts). No Spotify call
is made for one account with another account's token. What the app adds is a consent model and one
narrow server path that crosses from one user's request to another user's database or token.

## 2. Consent

Nothing about a person is shown to or usable by another person until both have agreed, and either can
end it at any moment.

States of a pair (`friend_links`, one row per pair, the two uids ordered `lo_uid < hi_uid`):

| from | event | actor | to |
|---|---|---|---|
| none | redeem B's code | A (not B) | pending (asker A) |
| pending | accept | the one who did not ask (B) | linked |
| pending | decline | B | none (row deleted) |
| pending | cancel | A (the asker) | none |
| linked | unlink | either | none (row and the pair's queued songs deleted) |
| any | either account deleted (deletion job step 1) | system | none |
| pending | 14 days old | daily sweep | none |

Everything else is refused: accepting your own request, redeeming your own code, redeeming a code for a
pair that already has a row, a code that expired or was used, an actor who is not in the pair. The pure
rule is `src/lib/friends/links.ts` (`linkStep`, every cell in tests/friends-links.test.ts); app-db.ts
runs each move as one statement whose WHERE clause is the same rule, so two racing requests cannot
both win.

**Codes.** A person makes a friend code on the Friends page (10 characters, Crockford base32, 50 bits,
from `crypto.getRandomValues`), shown once. Only its HMAC-SHA256 under a key derived from AUTH_SECRET
(HKDF, label `lazyboy:friend-code:v1`, as join-client.ts derives its key) is stored, so a leaked app
database cannot be searched for the code within its life. Stored beside it: the name the maker typed and
an expiry 24 hours out; one open code per person (a new one replaces it); a redeem deletes it (single
use). They give the code to the friend outside the app.

**The check number.** Redeeming makes a pending row with a random 4-digit number. The asker's page
says "Tell <maker name> the number 4071"; the maker's page says "<asker name> wants to link. Accept
only if they told you 4071." A typed name proves nothing, so the number is what ties the request to
the person the maker gave the code to: someone holding a leaked code sees the number but cannot make
the real friend say it over the channel the code went out on.

**What each side agrees to, on the screen where they agree.** Making a code, entering one and accepting
each show the same sentence: "A linked friend sees your Liked Songs and the songs in every playlist you
own, private ones included, with those playlists' names and song counts, and can add songs to your
Spotify queue unless you turn on Do not disturb. They never see your listening history. Either of you
can unlink at any time." with a link to /privacy. The act on that screen is the consent; existing users
are not asked again for anything else, since nothing changes for anyone who does not act.

**Names.** Each person types the name the other sees; the app never copies a Spotify display name into
a database (/privacy says the display name stays in the sign-in cookie, and it still does).

**Who may link.** Both users must be `active` in `users`, and `SIGNUPS=invite` (under `owner`, the
freeze, every friend path answers "Friends are off right now" and reads nothing of anyone). At most 5
rows (pending or linked) per person.

**What a stranger learns.** Every failed redeem (wrong code, expired, used, the maker inactive or at
their cap, a row already there) answers the same sentence: "That code didn't work. Check it, or ask
your friend for a new one." Only the asker's own state (their own cap, their own name missing) gets its
own sentence.

**Defaults.** Every existing user has no row in any friend table: not linked, no code, Do not disturb
off (nobody can send to them anyway). Deploying this changes nothing anyone sees of anyone else until
two people go through the code, number and accept steps.

## 3. Data (app database, schema step 6, additive)

No friend's Spotify data is copied into another user's database by the app. Everything below is in
`lazyboy-app`.

```sql
friend_codes (code_hash TEXT PRIMARY KEY, uid TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
              expires_at INTEGER NOT NULL)
friend_links (lo_uid TEXT NOT NULL, hi_uid TEXT NOT NULL, state TEXT NOT NULL,   -- pending | linked
              asker TEXT NOT NULL, lo_name TEXT NOT NULL, hi_name TEXT NOT NULL, check_no TEXT NOT NULL,
              created_at INTEGER NOT NULL, state_at INTEGER NOT NULL,
              lo_read_at INTEGER, hi_read_at INTEGER,   -- when lo last compared against hi, and back
              PRIMARY KEY (lo_uid, hi_uid), CHECK (lo_uid < hi_uid))
              + index (hi_uid)
friend_prefs (uid TEXT PRIMARY KEY, dnd INTEGER NOT NULL DEFAULT 0)
friend_queue (id TEXT PRIMARY KEY, from_uid TEXT NOT NULL, to_uid TEXT NOT NULL,
              uri TEXT NOT NULL, title TEXT NOT NULL, artist TEXT NOT NULL,
              status TEXT NOT NULL,   -- held | sending | delivered | refused | dropped
              reason TEXT,            -- premium | dnd | expired | failed
              attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, status_at INTEGER NOT NULL)
              + index (to_uid, status), index (from_uid, created_at)
```

`friend_queue` holds a song's uri, title and artist only while it is needed: held at most 7 days, and
every row deleted 7 days after it reached a final status, or at once when the pair unlinks
(Developer Terms IV.3.1.1, §8).

## 4. The cross-user path

One module, `src/lib/friends/cross.ts`, is the only code that opens a database or reads a token of a
uid other than the request's gated uid. Static checks (tests/isolation/static.test.ts): `forUserAt` is
imported only by identity-read.ts, tick-deps.ts and cross.ts; `freshStoredAccessToken` (auth.ts, below)
only by cross.ts; no file under src/app imports cross.ts but the friends actions. Every function in
cross.ts:

1. takes the gated uid (`me`, from `requireActionUser`) and the friend's uid as the client sent it;
2. asks app-db `linkedFriend(me, other)` in the same request, one statement: the row for the ordered pair
   with `state = 'linked'`, joined to both `users` rows with `status = 'active'`; a malformed uid, the
   same uid twice, or SIGNUPS=owner answer null before the statement. Null → "not linked", nothing read.
   It returns the friend's uid minted by app-db.ts (a minter, static S2) and the db_name it read;
3. opens the friend's database with `forUserAt(friendUid, dbName)` at that db_name (db.ts's open still
   checks the database's `owner_uid` against the uid; a mismatch is an isolation event);
4. returns only the computed result the feature needs, never the friend's rows as read, and never a
   message from the friend's store (every failure becomes a fixed sentence; a libSQL error can name the
   friend's database host).

| function | reads of the friend | returns about the friend |
|---|---|---|
| `compareLibraries` | `getLibraryTracks()` (Liked Songs + owned playlists, backups excluded) | per song in "only them" and "both": title, artist, album, cover link, uri, id; three counts |
| `friendPlaylists` | `getStoredPlaylists()` filtered to their owned ones, `getMeId()` | each owned playlist's id, name, song count |
| `comparePlaylists` | `getPlaylistTracks(id)` for one playlist id that `friendPlaylists`' rule says they own | the same per-song fields for "only theirs" and "both" |
| `saveFriendDiff` | as the compare it repeats | nothing: uris go into a playlist on *my* account |
| `queueForFriend` | the friend's stored access token if it has a minute left, never refreshed; one `POST /me/player/queue` | "sent", or a refusal (§6) |

Never returned: when they added a song, which playlist holds it, play counts, listening history, whether
they are playing now, their other friends, their Spotify id. Lists are capped at 2,000 rows each in the
answer, with the true counts beside them. The library and playlist reads stamp `lo_read_at`/`hi_read_at`
on the link, so the friend sees "last compared with your library: <date>".

No match score, percentage or other metric is computed or shown (Developer Policy III.13, §8).

**Side effects of `forUserAt` in another user's request**, accepted: it records the friend's db_name in
the process's name map (so `forUser(friendUid)` would resolve in that process afterwards; every
`forUser` call takes the gate's uid, and the map holds the same name the friend's own identity read
would set); the Turso reads are billed to the friend's database (the budget's daily reading per
database); the read-cost ledger is app-wide. No telemetry row names the reader as the friend.

## 5. Entry points (all server actions in `src/app/(app)/friends/actions.ts`)

Each starts with `requireActionUser()` (refusal → `{ ok: false, error: "Not authenticated" }` or the
retry answer), then a per-user in-process window, then its call. Registered in
`tests/isolation/authz-registry.ts` (AUTHZ.md); the page is gated by `requirePageUser()`. The cross-user
negative cases (no link, pending, declined, unlinked, a third user's link, a disabled or removed or
needs_reconnect friend, SIGNUPS=owner) are tests/isolation/friends-cross.test.ts, over two and three
synthetic users in their own databases.

| action | gate after the session | does |
|---|---|---|
| `createFriendCodeAction(name)` | 5 a minute | replaces my code; returns the plain code once and its expiry |
| `redeemFriendCodeAction(code, name)` | 5 a minute; code hash, unexpired, not mine; both active; caps | pending row with a check number, asker me; deletes the code |
| `answerFriendAction(other, accept)` | the row is pending and I am not the asker | linked, or row deleted |
| `removeFriendAction(other)` | the row includes me | row and the pair's queue rows deleted (cancel, decline-after, unlink) |
| `setDoNotDisturbAction(on)` | none (own row) | `friend_prefs`; on drops held songs to me (`dnd`) |
| `compareLibrariesAction(other)` | 10 a minute; `linkedFriend` | §4 |
| `friendPlaylistsAction(other)` | 10 a minute; `linkedFriend` | §4 (plus my own owned playlists, from my store) |
| `comparePlaylistsAction(other, mine, theirs)` | 10 a minute; `linkedFriend`; `theirs` owned by them, `mine` owned by me | §4 |
| `saveFriendDiffAction(other, spec)` | the library window (10 a minute); `linkedFriend` | recomputes the diff server-side, creates a playlist on my account (at most 2,000 songs; the reply says when it cut) |
| `queueForFriendAction(other, track)` | the player window (30 a minute); SQL limits below; `linkedFriend` | §6 |
| `linkedFriendsAction()` | none (own rows) | linked friends' uids and names, for the track menu |

The client never sends uris to save: the save recomputes from the stores.

## 6. Queue a song

From any track's right-click menu ("Queue for a friend", then a friend). The sender's track is looked up
in the sender's own store by title and artist (`findTrackWithPlaylists`) and must match the uri; the
stored title and artist go on the row (the sender cannot label a song as another).

**What the sender learns.** "Sent to <name>" whether the song went into the queue at once or waits:
the sender never learns whether the friend is playing, when a held song went out, or that it did. The
sender's list shows each song as "Sent" until it is final, and only a song that will never arrive
changes: "Not delivered: <name> isn't taking songs right now" (DND), "Not delivered: <name>'s Spotify
account can't take songs from apps (Spotify Premium is needed)", "Not delivered: <name> didn't open
Spotify within 7 days", "Not delivered" (any other failure). The receiver sees every song sent to them,
who sent it, when, and what happened.

1. One insert, `status = 'held'`, guarded in its own WHERE clause: the pair linked and both active, the
   receiver's DND off, the sender under 10 songs an hour and 30 a day (all receivers), the receiver under
   20 held. Zero rows inserted → one read names the reason, sent back as a sentence (DND: "<name> isn't
   taking songs right now"; limits: "You've sent a lot of songs. Try again later.").
2. Then, in the same request, one try with the receiver's stored token, only if it has more than a
   minute left (`freshStoredAccessToken`, never a refresh, so the sender's request never moves the
   friend's token row or grant state). The try first claims the row (`UPDATE ... SET status = 'sending'
   WHERE id = ? AND status = 'held' AND <link linked, both active, DND off>`); zero rows → nothing sent.
   - 2xx → `delivered`.
   - 404 (no active device), 429 → back to `held`.
   - 403 with reason PREMIUM_REQUIRED → `refused`/`premium`, and the sender hears the Premium sentence
     now. A 403 naming "not registered" or anything else → back to `held` (the friend's own step decides).
   - a timeout, network error or 5xx → `dropped`/`failed`: Spotify may have taken it, and a queue add
     cannot be repeated safely.
3. **Held songs** are delivered by the receiver's own tick step (lib/sync/step.ts). When the step's
   `/me/player` probe answered a player state (non-null `seen`, private sessions included), it calls
   `deliverHeld(sp, deadline)` with the step's own client (the receiver's token). That reads at most 5
   held rows for the receiver, oldest first, then claims and sends each in turn by step 2's claim, which
   re-checks the link, both users' status and DND at that moment, and SIGNUPS in code. Before each POST
   it checks the step's deadline. 404 and 429 count an attempt and leave it held; Premium refuses it; a
   timeout or 5xx fails it; the fifth attempt drops it (`failed`). The query runs only on a step that
   saw a player, through the `(to_uid, status)` index.
   **Latency bound:** a user's step runs every 2 minutes while they have played in the last 30 minutes
   and every 5 minutes when idle (harvest-policy.ts PROBE_EVERY_MS, IDLE_PROBE_EVERY_MS), on ticks about
   a minute apart; an open Lazy Boy tab claims a step at load. So, in normal running, a held song reaches
   the queue within about 6 minutes of the receiver's device becoming active (about 3 if they were
   listening in the last half hour). It waits longer when the receiver's probe is not running: the
   player bucket cooling after Spotify's quota refusal (up to 30 minutes), the receiver in backoff after
   failures (up to 60), or dormant (no sign-in for 30 days: no probe until they sign in).
4. Held 7 days → `dropped`/`expired` (the daily sweep). A row stuck in `sending` for 10 minutes (a
   crash between the claim and the answer) → `dropped`/`failed`. Every final row is deleted 7 days
   later.

**Do not disturb** (receiver): on, new sends are refused ("<name> isn't taking songs right now") and
held songs to them are dropped (`dnd`), which the sender sees as not delivered. Off by default.

## 7. Deletion, disable, restore, backups

The deletion job's step 1 batch (deletion.ts, shared with `user.mjs --remove`) deletes, while the row is
`deleting`: every `friend_links` row naming the uid, their `friend_codes` and `friend_prefs` rows, and
every `friend_queue` row from or to them; step 5 deletes them again before the row becomes `deleted`.
Their friends' pages lose the link and the songs between them at once.
A disabled, removed, revoked or needs_reconnect user keeps their rows, and `linkedFriend`, the queue
insert and the delivery claim refuse them (status must be `active`), so nothing crosses until they are
active again. The daily sweep also deletes any friend row naming a uid with no `users` row, pending rows
14 days old, and expired codes.

**What the deletion cannot reach:** a playlist a friend saved from a comparison is a playlist on the
friend's own Spotify account; it stays there after an unlink or a deletion. /privacy says so.

**Restore of `lazyboy-app`** (SECURITY.md "Restores"): the copy would revive links, codes and DND choices
undone since it was taken, so the runbook deletes every row of the four friend tables before the pingers
resume. Everyone is unlinked; they link again.

**Backups** (ops/zenbook-backup/backup.py): the app copy deletes every row of the four friend tables
(they name two people, or a friend's choice), with a test that seeds rows and checks them gone.

## 8. Spotify's terms (fetched Dec 22, 2026: Developer Terms "Last Updated: December 8, 2026";
Developer Policy "Effective as of 7 January, 2027")

- Terms V.4: "For all other Spotify Personal Data obtained through use of the Spotify Platform, you must
  obtain explicit consent from the user who provided the data to us before using it for any purpose
  other than displaying it back to the user on your SDA." Showing A's library to B is such a purpose, so
  the explicit consent is §2's code, number and accept, with the disclosure on the screen, given by A
  before anything of A's is read for B.
- Terms Appendix A §5.2: "Developer shall let data subjects withdraw their consent or direction at any
  time". Unlink, from either side, at once.
- Terms IV.2.5: "do not transfer Spotify Content to third parties, including directly or indirectly
  transferring any data ... to, or use such data in connection with, any ad network, ad exchange, data
  broker, or other advertising or monetization-related toolset, even if a user consents". The linked
  friend is another end user of the same app, not an ad, data-broker or monetization toolset; nothing
  leaves the app.
- Policy III.13: "Do not analyze the Spotify Content or the Spotify Service for any purpose, including
  without limitation, creating new or derived listenership metrics, benchmarking, functionality, usage
  statistics, user metrics, or building profiles of users". Read broadly this covers any set operation,
  including the app's existing own-playlist Subtract and Clean. We keep to lists the user acts on (save
  as a playlist), and compute no match score, percentage, ranking or profile. Risk noted for Rem.
- Policy III.11: "Do not build products or services that mimic, or replicate or attempt to replace a core
  user experience of Spotify". Spotify's Blend and Jam are social; ours is a set difference saved as a
  playlist and a queue add, neither a shared mixed playlist nor a live shared session. Risk noted.
- Terms IV.3.1.1: "You may temporarily store Spotify Content only to the extent it is essential for the
  immediate operation ... and you must promptly delete such Spotify Content once those specific needs
  are met." The queue rows' title and artist: §6 step 4's bounds.
- Terms IV.2.4.2: no "excessive service calls that are not strictly required". Held delivery rides the
  probe the step already makes; it adds a call only per song sent.
- Policy I.1.2 and Terms V.8: delete within five days of disconnection: §7.
- Playback control: nothing in either document forbids an app adding to a user's queue with that user's
  own grant; the receiver consented (the link) and can refuse (DND, unlink). Player endpoints need
  Premium (§6 step 2).

Nothing here is cut by a clause.

## 9. /privacy and /terms

/privacy: "Who it is shared with" names exactly what a linked friend sees and can do; "What it collects"
gains the friend rows; "Why" and "Each person sees only their own data" are qualified; the accounts
database's list, the deletion list, "The app shows nobody anyone else's listening" (still true: no
listening is shown) and the saved-comparison caveat are reworded where they would become false. /terms
says a linked friend may add songs to your queue. TERMS_VERSION moves to 2026-12-22.

The consent line on /login (components/consent-line.tsx, another chat's) is not changed here: its "It
goes nowhere ... your data stays with you" stays true for anyone who never links, and is not literally
true for someone who links (their library is shown to the friend they accepted).

## 10. Rollout

1. Deploy: the production build applies schema step 6 (additive; older code ignores the tables).
2. The Zenbook backup script is reinstalled before the first friend row exists, or its unknown-table
   check fails the nightly copy (it refuses tables it does not name).
3. The Zenbook tick worker (ops/zenbook-tick) is rebuilt and restarted so its steps deliver held songs;
   until then held songs go out only on ticks Vercel's route serves and on immediate sends.
4. `SIGNUPS=invite` must be set (it is, since Phase 4a) or every friend path refuses.
5. Premium: a receiver on a free account can be linked and compared, but cannot receive songs.
6. Development mode: friends are already among the app's allowlisted users; nothing new on Spotify's
   dashboard.

## 11. Review of the first draft (fresh context, Dec 22)

Fixed in this version: the sender learned when the friend was playing (F1: one "Sent" answer, no
delivery state or time for the sender); a typed name was the only check on who redeemed (F2: the check
number); a queue add could repeat (F3: the `sending` claim, no retry after a timeout); delivery skipped
the status and SIGNUPS checks (F4); the backup kept two-uid tables whole (F5); a saved comparison
outlives the link (F6: disclosed); private playlists were exposed without saying so (F7: the disclosure
on each consent screen); existing users never saw new terms (F8: the disclosure at the act); a restore
revived unlinks (F9: the runbook clears the friend tables); /privacy sentences missed (F10); refusals
told a stranger the maker's state and store errors could leak a host (F11); the Premium message
caught other 403s and the immediate path could refresh the friend's grant (F12); delivery's trigger,
deadline and attempt count (F13); rows outliving an unlink, pending rows and codes never expiring, an
unkeyed code hash (F14); static checks that could not exist as written (F15).
Left as decisions for Rem: per-playlist sharing instead of "every playlist you own"; whether to
re-ask existing users to accept the new /privacy.
