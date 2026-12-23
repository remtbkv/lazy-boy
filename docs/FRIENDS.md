# FRIENDS.md: linked friends, library compare, playlist diff, queue a song

Rem, Dec 22, 2026, 11:11 PM: "queuing songs for friends that are registered through our app, as well
as comparing libraries from them ... if it's going through the middleman of this app, then you can
compare libraries with friends who register for this app ... turn it into the proper functional
section." This file is the contract for the Friends page (branch `feat/friends`).

## 1. Why the old blocker does not apply

ROADMAP's "BLOCKER for all friend features" is about reading another account's data with *your own*
token: Spotify's Personal tier (development mode) answers 403. Every friend here is a Lazy Boy user:
their library is already in *their own* database (the cron's rescan, with *their* token), and their
queue can be written with *their own* grant (`user-modify-playback-state`, scopes.ts). So no Spotify
call is made for another account with the wrong token. What the app adds is a consent model and one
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
| linked | unlink | either | none |
| any | either account deleted (deletion job step 1) | system | none |

Everything else is refused: accepting your own request, redeeming your own code, redeeming a code
for a pair that already has a row, a code that expired or was used, an actor who is not in the pair.
The pure rule is `src/lib/friends/links.ts` (`linkStep`); app-db.ts runs each transition as one
statement whose WHERE clause is the same rule, so two racing requests cannot both win.

**Codes.** A person makes a friend code on the Friends page (10 characters, Crockford base32, about
50 bits, from `crypto.getRandomValues`), shown once. Only its SHA-256 is stored (`friend_codes`), with
the name the maker typed and an expiry 24 hours out; one open code per person (a new one replaces it);
a redeem deletes it (single use). They give the code to the friend outside the app. The friend enters it
with the name *they* want shown; that creates the pending row. The maker sees "<name> wants to link"
and accepts or declines. So both have acted: the maker twice (made the code, accepted the named
request), the asker once (entered the code). A leaked code alone links nobody: the maker still has to
accept a request that shows the asker's chosen name.

**Names.** Each person types the name the other sees; the app never copies their Spotify display name
into a database (/privacy says the display name stays in the sign-in cookie, and it still does).

**Who may link.** Both users must be `active` in `users`, and `SIGNUPS=invite` (under `owner`, the
freeze, every friend path answers "Friends are off right now" and reads nothing of anyone). At most 5
rows (pending or linked) per person.

**Defaults.** Every existing user has no row in any friend table: not linked, no code, Do not disturb
off (nobody can send to them anyway). Deploying this changes nothing anyone sees of anyone else until
two people go through the code-and-accept steps.

## 3. Data (app database, schema step 6, additive)

No friend's Spotify data is copied into another user's database. Everything below is in `lazyboy-app`.

```sql
friend_codes (code_hash TEXT PRIMARY KEY, uid TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
              expires_at INTEGER NOT NULL)
friend_links (lo_uid TEXT NOT NULL, hi_uid TEXT NOT NULL, state TEXT NOT NULL,   -- pending | linked
              asker TEXT NOT NULL, lo_name TEXT NOT NULL, hi_name TEXT NOT NULL,
              created_at INTEGER NOT NULL, state_at INTEGER NOT NULL,
              lo_read_at INTEGER, hi_read_at INTEGER,   -- when lo last compared against hi, and back
              PRIMARY KEY (lo_uid, hi_uid), CHECK (lo_uid < hi_uid))
              + index (hi_uid)
friend_prefs (uid TEXT PRIMARY KEY, dnd INTEGER NOT NULL DEFAULT 0)
friend_queue (id TEXT PRIMARY KEY, from_uid TEXT NOT NULL, to_uid TEXT NOT NULL,
              uri TEXT NOT NULL, title TEXT NOT NULL, artist TEXT NOT NULL,
              status TEXT NOT NULL,   -- held | delivered | refused | dropped
              reason TEXT,            -- premium | dnd | unlinked | expired | failed
              attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, status_at INTEGER NOT NULL)
              + index (to_uid, status), index (from_uid, created_at)
```

`friend_queue` holds a song's uri, title and artist only while it is needed: held at most 7 days, and
every row deleted 7 days after it reached a final status (Developer Terms IV.3.1.1, §8 below).

## 4. The cross-user path

One module, `src/lib/friends/cross.ts`, is the only code that opens a database or uses a token of a
uid other than the request's gated uid. Static check: `forUserAt` is imported only by identity-read.ts,
tick-deps.ts and cross.ts (static.test.ts S2), and only cross.ts imports `getValidAccessTokenFor` for a
uid it did not get from the gate. Every function in it:

1. takes the gated uid (`me`, from `requireActionUser`) and the friend's uid as the client sent it;
2. asks app-db `linkedFriend(me, other)` in the same request, one statement: the row for the ordered pair
   with `state = 'linked'`, joined to both `users` rows with `status = 'active'`; a malformed uid, the
   same uid twice, or SIGNUPS=owner answer null before the statement. Null → "not linked", nothing read;
3. opens the friend's database with `forUserAt(friendUid, dbName)` at the db_name that statement read
   (db.ts's open still checks the database's `owner_uid` against the uid; a mismatch is an isolation
   event);
4. returns only the computed result the feature needs (below), never the friend's rows as read.

| function | reads of the friend | returns about the friend |
|---|---|---|
| `compareLibraries` | `getLibraryTracks()` (Liked Songs + owned playlists, backups excluded) | per song in "only them" and "both": title, artist, album, cover link, uri, id; three counts |
| `friendPlaylists` | `getStoredPlaylists()` filtered to their owned ones, `getMeId()` | each owned playlist's id, name, song count |
| `comparePlaylists` | `getPlaylistTracks(id)` for one playlist id that `friendPlaylists`' rule says they own | the same per-song fields for "only theirs" and "both" |
| `friendDiffUris` (Save) | as the compare it repeats | nothing: uris go into a playlist on *my* account |
| `queueForFriend` | the friend's token, one `POST /me/player/queue` | queued / held / refused (Premium) / not taking songs (DND) |

Never returned: when they added a song, which playlist holds it, play counts, listening history, their
other friends, their Spotify id. Lists are capped at 2,000 rows each in the answer, with the true counts
beside them. The two library and playlist reads stamp `lo_read_at`/`hi_read_at` on the link, so the
friend sees "last compared with your library: <date>" (the audit the data's owner can read).

No match score, percentage or other metric is computed or shown (Developer Policy III.13, §8).

## 5. Entry points (all server actions in `src/app/(app)/friends/actions.ts`)

Each starts with `requireActionUser()` (refusal → `{ ok: false, error: "Not authenticated" }` or the
retry answer), then a per-user in-process window, then its call. Registered in
`tests/isolation/authz-registry.ts` (AUTHZ.md); the page is gated by `requirePageUser()`.

| action | gate after the session | does |
|---|---|---|
| `createFriendCodeAction(name)` | none (own row) | replaces my code; returns the plain code once and its expiry |
| `redeemFriendCodeAction(code, name)` | 5 a minute; code hash, unexpired, not mine; both active; caps | pending row, asker me; deletes the code |
| `answerFriendAction(other, accept)` | the row is pending and I am not the asker | linked, or row deleted |
| `removeFriendAction(other)` | the row includes me | row deleted; held songs between us dropped (`unlinked`) |
| `setDoNotDisturbAction(on)` | none (own row) | `friend_prefs`; on drops held songs to me (`dnd`) |
| `compareLibrariesAction(other)` | 10 a minute; `linkedFriend` | §4 |
| `friendPlaylistsAction(other)` | 10 a minute; `linkedFriend` | §4 (plus my own owned playlists, from my store) |
| `comparePlaylistsAction(other, mine, theirs)` | 10 a minute; `linkedFriend`; `theirs` owned by them, `mine` owned by me | §4 |
| `saveFriendDiffAction(other, spec)` | 10 a minute (library window); `linkedFriend` | recomputes the diff server-side, creates a playlist on my account (at most 2,000 songs; the reply says when it cut) |
| `queueForFriendAction(other, track)` | 30 a minute (player window); SQL limits below; `linkedFriend`; DND off | §6 |
| `linkedFriendsAction()` | none (own rows) | linked friends' uids and names, for the track menu |

The client never sends uris to save: the save recomputes from the stores, so a client cannot write
anything into a playlist that the diff did not produce.

## 6. Queue a song

From any track's right-click menu ("Queue for a friend", then a friend). The sender's track is looked up
in the sender's own store by title and artist (`findTrackWithPlaylists`) and must match the uri; the
stored title and artist go on the row (the sender cannot label a song as another).

1. One insert, `status = 'held'`, guarded in its own WHERE clause: the pair linked and both active, the
   receiver's DND off, the sender under 10 songs an hour and 30 a day (all receivers), the receiver under
   20 held. Zero rows inserted → one read names the reason, sent back as a sentence.
2. Then one try with the receiver's token (`getValidAccessTokenFor(friend)`, client owner = friend,
   source `friend-queue`): `POST /me/player/queue?uri=...`.
   - 2xx → `delivered`; the sender reads "Queued for <name>".
   - 404 (no active device) → stays `held`; "<name> isn't playing right now. It goes into their queue
     when they next open Spotify."
   - 403 PREMIUM_REQUIRED, or a bare 403 → `refused`/`premium`; "Spotify only lets an app add to the
     queue of a Premium account, and <name>'s isn't. The song wasn't sent." Never held.
   - 429, network, 5xx → stays `held` (the tick retries).
3. **Held songs** are delivered by the receiver's own tick step (lib/sync/step.ts): when the step's
   `/me/player` probe sees a device (a non-null player state), it calls `deliverHeld(uid, sp)` with the
   step's own client (the receiver's token; no other user's token is in a step). It reads at most 5 held
   rows for that uid, oldest first, each joined to its link and DND (a song whose link ended or whose
   receiver turned DND on is dropped, not sent), and sends each. 404 leaves it held; 403 Premium refuses
   it; any other failure counts an attempt, and the fifth drops it (`failed`). The query runs only on a
   step that saw a device, through the `(to_uid, status)` index.
   **Latency bound:** a user's step runs every 2 minutes while they have played in the last 30 minutes
   and every 5 minutes when idle (harvest-policy.ts PROBE_EVERY_MS, IDLE_PROBE_EVERY_MS), on ticks about
   a minute apart; an open Lazy Boy tab claims a step at load. So a held song reaches the queue within
   about 6 minutes of the receiver's device becoming active (about 3 if they were listening in the last
   half hour). A dormant friend (no sign-in for 30 days) is not probed, so their held songs wait for
   their next sign-in or expire.
4. Held 7 days → `dropped`/`expired` (the daily sweep). Every final row is deleted 7 days later. The
   sender sees each song's state on the Friends page; the receiver sees who sent what. No song is
   dropped without a state the sender can read.

**Do not disturb** (receiver): on, new sends are refused ("<name> isn't taking songs right now") and
held songs to them are dropped (`dnd`), which the sender sees. Off by default.

## 7. Deletion and disable

The deletion job's step 1 batch (deletion.ts, shared with `user.mjs --remove`) deletes, while the row is
`deleting`: every `friend_links` row naming the uid, their `friend_codes` and `friend_prefs` rows, and
every `friend_queue` row from or to them; step 5 deletes them again before the row becomes `deleted`.
A disabled, removed, revoked or needs_reconnect user keeps their rows, and `linkedFriend` and the
queue insert refuse them (status must be `active`), so nothing crosses until they are active again.
The daily sweep also deletes any friend row naming a uid with no `users` row.

Backups (ops/zenbook-backup/backup.py) copy no friend table: every row names two people, and the
backup keeps only Rem's rows.

## 8. Spotify's terms (fetched Dec 22, 2026: Developer Terms "Last Updated: December 8, 2026";
Developer Policy "Effective as of 7 January, 2027")

- Terms V.4: "For all other Spotify Personal Data obtained through use of the Spotify Platform, you must
  obtain explicit consent from the user who provided the data to us before using it for any purpose
  other than displaying it back to the user on your SDA." Showing A's library to B is such a purpose, so
  the explicit consent is §2's code-and-accept, given by A before anything of A's is read for B.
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
  are met." The queue rows' title and artist: §6 step 4's 7-day bounds.
- Terms IV.2.4.2: no "excessive service calls that are not strictly required". Held delivery rides the
  probe the step already makes; it adds a call only per song sent.
- Policy I.1.2 and Terms V.8: delete within five days of disconnection: §7.
- Playback control: nothing in either document forbids an app adding to a user's queue with that user's
  own grant; the receiver consented (the link) and can refuse (DND, unlink). Player endpoints need
  Premium (§6 step 2).

Nothing here is cut by a clause.

## 9. /privacy and /terms

/privacy changes "Who it is shared with: No one." to name exactly what a linked friend sees and can do,
adds the friend rows to "What it collects", and qualifies "Each person sees only their own data".
/terms says a linked friend may add songs to your queue. TERMS_VERSION moves to 2026-12-22.
The consent line on /login (components/consent-line.tsx, another chat's) is not changed here: its "It
goes nowhere ... your data stays with you" stays true for anyone who never links, and is not literally
true for someone who links (their library is shown to the friend they accepted).

## 10. Rollout

1. Deploy: the production build applies schema step 6 (additive; older code ignores the tables).
2. The Zenbook tick worker (ops/zenbook-tick) is rebuilt and restarted so its steps deliver held songs;
   until then held songs are delivered only on ticks Vercel's route serves and on immediate sends.
3. The Zenbook backup script (ops/zenbook-backup/backup.py) is reinstalled first, or its unknown-table
   check fails the nightly copy.
4. `SIGNUPS=invite` must be set (it is, since Phase 4a) or every friend path refuses.
5. Premium: a receiver on a free account can be linked and compared, but cannot receive songs.
6. Development mode: friends are already among the app's 5 allowlisted users; nothing new on Spotify's
   dashboard.
