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
| pending | accept with the right number | the one who did not ask (B) | linked |
| pending | a third wrong number | B | none (row deleted) |
| pending | decline | B | none (row deleted) |
| pending | cancel | A (the asker) | none |
| linked | unlink | either | none (row deleted; the pair's queued songs scrubbed, §6) |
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
use). Expired codes (anyone's) are deleted on every make and redeem and by the daily sweep, so an
unused code's row lasts at most 24 hours plus the time to the next of those, under 2 days (/privacy
says "deleted within 2 days of being made"). They give the code to the friend outside the app.

**The check number.** Redeeming makes a pending row with a random 4-digit number. The asker's page
says "Tell <maker name> the number 4071"; the maker's page says "<asker name> wants to link. Type the
four-digit number they read out to you." and never receives the number (readFriendsView sends
`checkNo` only on the asker's own pending row). `acceptFriend(me, other, number)` compares the number
inside the accepting UPDATE; a wrong number counts a try (`accept_tries`), and the third wrong one
deletes the request. A typed name proves nothing, so the number is what ties the request to the person
the maker gave the code to: someone holding a leaked code sees the number but cannot make the real
friend say it over the channel the code went out on, and the maker cannot accept without hearing it.

**What each side agrees to, on the screen where they agree.** Making a code, entering one and accepting
each show the same sentence: "A linked friend sees the songs in every playlist you own that is public
on Spotify, with those playlists' names and song counts, and can add songs to your Spotify queue unless
you turn on Do not disturb. They never see your Liked Songs, your private playlists, playlists you only
follow or collaborate on, or your listening history. Either of you can unlink at any time." with a link
to /privacy (friends-client.tsx DISCLOSURE; the scope is Rem's decision of Dec 23: "every playlist u own
thats public"). The act on that screen is the consent. Existing users, linked or not, are not asked to
accept anything again (Rem, Dec 23): nothing in the branch prompts it, and TERMS_VERSION is recorded
only for a new request (app-db.ts), never checked against an existing user.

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

No friend's Spotify data is copied into another user's database by the app. Each user's own
database gains `playlists.is_public` (user schema 4, additive, db.ts migratePlaylistPublic): Spotify's
`public` field from the library scan's `/me/playlists` read, 1 or 0, NULL when unknown (rows stored
before step 4 until the next scan, or a playlist Spotify sent without the field). Only 1 counts as
public. A flip either way is a structural change in store-diff.ts, so the next library scan
rewrites the list and the friend's view follows. Until then the friend sees the last scanned state,
for no longer than 6 hours after their last complete scan: cross.ts serves a friend's playlists or compare data
only while the friend's `library_synced_at` meta value is under FRIEND_SCAN_MAX_AGE_MS = 6 h old.
library.ts writes that stamp only when a scan reaches the end; `playlists_synced_at` would not do,
because storePlaylists writes it at the start of every scan, one later cut short or stopped by a 429
included. The list a complete scan stored was read at that scan's start, so a playlist made private
just before can show for 6 hours plus that scan's length.
[Lane 72716, follow-up 4: storePlaylists no longer writes `playlists_synced_at`; nothing read it once
this check moved off it (git grep found only scripts/test-playlist-sync.mjs, which checked the write
itself). Rows written before stay in each user's meta, unread.]
[Lane 72716: a user whose every scan is cut short (an owned playlist too long to read inside one
tick, which is read again from its first page each time, or a Liked fill of thousands) never got
`library_synced_at`, so their friends were refused until they opened the app. library.ts now also
writes `library_listed_at` at the end of every scan that did not throw, complete or cut short at
its deadline, a lost lease or an unfinished Liked read: the time just before that scan read the
playlist list it stored. Every such scan stored the list, each playlist's public flag with it,
before it stopped, so the flags a friend is shown are no older than that stamp. cross.ts serves
while the later of the two stamps (db.ts getFriendScanAt, one meta read) is under 6 hours old. A
scan that threw (a 429 or a 401 from Spotify, a store failure) writes neither, so it does not count,
even when it stored the list before it threw. For a cut scan the bound counts from its list read,
so the "plus that scan's length" above applies only to a complete one. The songs of a playlist a
cut scan did not reach are those an earlier scan stored; which playlists are shown is the list's,
and /privacy says "ended without an error" in place of "finished".]
[Lane 72730 (review of 72716, the blocker): that last sentence was a leak. A playlist edited while
private (a song removed) and then made public was listed public by the next scan while its stored
songs were still the private era's, and a scan cut before it re-read them (or a friend's read before
any scan re-read them) served them; on main the hole lasted until the next scan reached the
playlist, at most the 6 hours, and `library_listed_at` let cut scans extend it without end. The
rule now: a playlist's songs reach a friend only when its stored tracks were read at the
snapshot_id the last stored list reported it public at. storePlaylists keeps that list's snapshots
of its public playlists in meta `public_snaps` (one JSON row, written in every tier with the list,
no write when unchanged; no schema step); cross.ts ownedPlaylists compares each with the playlist's
`plsnap:<id>` (the snapshot its stored tracks were read at). A playlist whose two differ, or that
has either missing, is left out of the library compare, the picker and the playlist compare, with
no error, until a scan reads its songs at the listed snapshot. Equal snapshots mean the stored
songs are the playlist's songs at a version the list saw public. A list stored by code older than
this rule (the Zenbook worker before its rebuild) rewrites `playlists` without touching
`public_snaps`: a flag it flips to public meets an entry the newer code wrote while the playlist was
public, or none, so it can hold a playlist back but never serve a private era's songs.]
[Lane 72737 (review of 72730): `plsnap` was the snapshot read before the tracks (the scan's list
read, the playlist page's and the tracks route's header read, finding 70116-4), so an edit between
the two left the tracks newer than it: a playlist the list read public, then made private and added
to before the scan read its tracks, served the added song until the next list scan. And a tracks
write with no snapshot (actions.ts's playlistTracksCached and resumePlaylist, which fill an empty
cache) left the old `plsnap` beside the new tracks. Now db.ts storePlaylistTracks stores a
snapshot as `plsnap` only when the caller read it again after the tracks and got the same one
(`confirmed`), or when it is not the playlist's `public_snaps` entry (so no friend is served by it,
and the snapshot still spares the next read as before); otherwise, and on any write with no
snapshot, it deletes `plsnap` in the same batch, and the next scan reads the playlist again. The
library scan reads the snapshot again (`/playlists/{id}?fields=snapshot_id`, one Spotify call)
after the tracks of each playlist its list reports public and has to re-read; a failed read
stores the tracks unconfirmed, and a 429 or a 401 stops the scan as the tracks read does. Not
closed: a list read that lands in another scan between this writer's header read and its tracks
read, and commits after its write, can still match an unconfirmed `plsnap`; the window is that
scan's list read to its storePlaylists commit.]
[Lane 72748 (review of 72737), three changes. (1) storePlaylistTracks reads the stored rows, diffs, then
writes in a batch; another writer committing in between left some of its rows under the snapshot the
batch stored, so private-era songs could be served under a confirmed `plsnap`, and no later scan
repaired it. Every batch that changes a playlist's rows, the removal of one song included, now writes a
fresh `pltracks_at:<id>`; the batch compares it with the one read beside the rows, and when it moved
deletes `plsnap`, confirmed or not, so the playlist is hidden until the next scan reads it. (2) A write
that leaves every stored row as it was (a clean's re-read, a stale tab's) no longer deletes a `plsnap`
that already names them. (3) `public_snaps` holds only the playlists the user owns: a followed one's
`plsnap`, deleted by a visit, never came back, since scans read only owned playlists. The scan's
snapshot re-read also ends by the tracks read's own stop, 30 s past the scan's deadline, and is not
begun with under 2 s left; the tracks are then stored unconfirmed.]
[Lane 72751, two changes. (1) cross.ts checked `public_snaps` against `plsnap` in statements of their own
and read the tracks after, so a private-era store landing in between was served once. Every read of a
friend's playlists or songs now starts from one clause in db.ts (`FRIEND_VISIBLE`) that makes the whole
check (owned, public, not collaborative, not a Clean backup, the two snapshots equal), so the check and the
songs are one statement. The playlist compare matches the handle first and its tracks read checks again: a
playlist that stopped being visible in between is refused. (2) The window lane 72737 left open above is
closed. Such a visit's `plsnap`, stored before the list is, was accepted when the list's snapshot matched
it. storePlaylists now gets the time just before its list was read, and for each `public_snaps` entry it
adds or changes deletes, in the same batch, a `plsnap` that already equals it, unless the tracks
(`pltracks_at`, stamped after they were read) are over a minute older than that time (the minute allows
for two machines' clocks). Tracks read before the list was, under the snapshot the list still reports, are
that version. The scan then reads a dropped playlist again: one more read of it and a confirm, only when a
visit's store fell in that minute or during the list read.]
[Lane 72764 (review 72761 of 72751), two changes. (1) That deletion did more than cost a read: it hid the
playlist from friends, one public all along included, until a scan's re-read finished, so a re-read that
failed or was cut left it hidden, and one too long for a tick left it hidden for good. The `plsnap` is now
marked instead of deleted (`?` before its value, db.ts `UNVOUCHED`): it still equals no snapshot, so the
playlist is hidden and the scan still reads it again, but the scan can also vouch for the songs already
stored. They were read after the playlist was seen at that snapshot, so any later sight of it at the same
snapshot shows they are that version. When the re-read fails or is cut, the scan asks for the snapshot once
(`/playlists/{id}?fields=snapshot_id`; the track reads stop 5 s sooner while a playlist waits, to leave
time for it). Failing that, the next list that still reports the snapshot vouches for them if they were
read over a minute before it, with no Spotify call. The mark is cleared only if the tracks were not stored
again meanwhile (`pltracks_at`). A snapshot that moved vouches for nothing, so a private period's song is
still never served. What remains: when the confirm fails too, has no time left, or a 429 or a 401 stops the
scan first, the playlist is hidden until the next scan stores a list [lane 72766: a 429 or a 401 on the
confirm itself no longer stops the scan; more that remains, below]. (2) The library compare's one
statement returned every song in one answer, and sqld refuses one over 10 MB: 20,000 songs worked and
22,000 failed. `getFriendVisibleTracks` now reads 5,000 songs a statement and each statement makes the
whole check, so a playlist hidden between two pages gives no more songs [lane 72766: and none of those
already read].]
[Lane 72766 (review 72765 of 72764), four changes. (1) A playlist made private between two pages gave no
more songs, but the ones earlier pages had read were still served. Each page now also answers which
playlists are visible at that moment, and a playlist a later page refuses loses the songs already read: the
answer holds only playlists visible at the last page. (2) An unconfirmed store at the snapshot the list
already reports (the owner's visit after a scan listed the new version, or a scan's own store whose
snapshot re-read failed or had no time) deleted `plsnap`, so a playlist too long for one tick, public all
along, was hidden for good. It is now marked as above. The guarantee is the same: the tracks were read
after the playlist was seen at that snapshot, and only a later sight of the same snapshot clears the mark.
A re-read that answered another snapshot still deletes it. What remains hidden, and until when: a marked
playlist, until the next scan whose list still reports the snapshot (at least a minute after the store) or
whose confirm does; and one whose `plsnap` is deleted (that differing re-read, a tracks write with no
snapshot, or two writers' rows mixed, lane 72748), or whose stored songs are an older version than the
list's, until its songs are read whole, by a scan or, when it is too long for one, by the owner opening it,
and then vouched for as a marked one is. (3) A song removed between two pages moved the later positions
down one, and the song at the page boundary was skipped. The page also answers the rows' stamp
(`pltracks_at`); when it moved, the playlist the page ended in is read again from its start. One that keeps
changing is started over 5 times, then the compare answers that the playlists couldn't be read. (4) A 429
or a 401 on the confirm of lane 72764 ends those calls, not the scan, so a cut scan writes
`library_listed_at` as it did before them.]
Past the bound it answers "<name>'s playlists
aren't available right now.", which says nothing about when the friend was last active.
The bound comes from the rescan intervals: every 30 minutes for an active user, every 150 for an
idle one (tick.ts RESCAN_ACTIVE_MS, RESCAN_IDLE_MS), economy's floor 120 (budget/modes.ts); 6 hours
is more than twice the longest, so one missed or failed rescan does not cut a friend off. It is
what makes the bound real for a dormant user (no sign-in for 30 days, whom the tick never rescans)
and in freeze (no rescans at all): their friends see nothing of theirs until a scan runs. Everything below is in
`lazyboy-app`.

```sql
friend_codes (code_hash TEXT PRIMARY KEY, uid TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
              expires_at INTEGER NOT NULL)
friend_links (lo_uid TEXT NOT NULL, hi_uid TEXT NOT NULL, state TEXT NOT NULL,   -- pending | linked
              asker TEXT NOT NULL, lo_name TEXT NOT NULL, hi_name TEXT NOT NULL, check_no TEXT NOT NULL,
              created_at INTEGER NOT NULL, state_at INTEGER NOT NULL,
              lo_read_at INTEGER, hi_read_at INTEGER,   -- when lo last compared against hi, and back
              accept_tries INTEGER NOT NULL DEFAULT 0,  -- wrong check numbers typed (3 deletes the row)
              PRIMARY KEY (lo_uid, hi_uid), CHECK (lo_uid < hi_uid))
              + index (hi_uid)
friend_prefs (uid TEXT PRIMARY KEY, dnd INTEGER NOT NULL DEFAULT 0)
friend_queue (id TEXT PRIMARY KEY, from_uid TEXT NOT NULL, to_uid TEXT NOT NULL,
              uri TEXT NOT NULL, title TEXT NOT NULL, artist TEXT NOT NULL,
              status TEXT NOT NULL,   -- held | sending | delivered | refused | dropped
              reason TEXT,            -- premium | dnd | expired | failed | unlinked
              attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, status_at INTEGER NOT NULL)
              + index (to_uid, status), index (from_uid, created_at)
              + clock_at INTEGER   -- app schema step 8 (lane 72730): when a held song's 7 days count
                                   -- from; NULL = created_at (§6 step 4)
friend_reads (uid TEXT PRIMARY KEY, day TEXT NOT NULL, n INTEGER NOT NULL)
              -- friends' reads of uid's database on one UTC day (§4's cap); only today's row is kept
              + stale_at INTEGER   -- app schema step 7 (lane 72716): when a read last found uid's
                                   -- scan too old to serve (§4); NULL until then
```

`friend_queue` holds a song's uri, title and artist only while it is needed: held at most 7 days, and
every row deleted 7 days after it reached a final status. [Lane 72716: the 7 days run only while
held songs are delivered; while delivery is paused (§6 step 4) a song stays held past them.]
[Lane 72730: and they count only time delivery ran (`clock_at`, §6 step 4), so a held row can stay
longer than 7 days by the length of the pauses it lived through, plus at most a day of grace.]
[Lane 72737: the grace at a resume is now no longer than the pause it follows, so "at most a day"
holds per resume, and each resume's grace is bounded by its own pause.] When the pair unlinks, the pair's rows lose
their uri, title and artist at once and leave both pages (`reason = 'unlinked'`); the bare rows (two
uids, two times) stay until the daily sweep after they are a day old, because the send limits count
them, so unlinking and linking again does not reset a sender's 10 an hour and 30 a day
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
| `compareLibraries` | `getFriendVisibleTracks()`: every visible playlist's songs, checked in the same statement [lane 72751; it was `getStoredPlaylists()`, `getMeId()`, then `getPlaylistTracks(id)` for each owned public playlist]; never Liked Songs | per song in "only them" and "both": title, artist, album, cover link, uri, id; three counts |
| `friendPlaylists` | `getFriendVisiblePlaylists()` [lane 72751; it was `getStoredPlaylists()` filtered to their owned public ones, `getMeId()`] | each owned public playlist's handle (below), name, song count |
| `comparePlaylists` | `getFriendVisiblePlaylists()`, then `getFriendVisiblePlaylistTracks(id)`, which checks again [lane 72751; it was `getPlaylistTracks(id)`], for the owned public playlist whose handle the client sent; a handle of one made private since is refused | the same per-song fields for "only theirs" and "both" |

**What the friend's side is.** Only playlists the friend owns that Spotify marks public. Liked Songs are
private on Spotify, so they are out; a private playlist is out; a playlist they follow or only
collaborate on is out (they do not own it, and Spotify does not let a collaborative playlist be public).
The library compare's friend side is the union of those playlists' songs. [Lane 72730: of those
whose stored songs were read at the snapshot the list reported them public at (§3); any other is
left out, with no error.] **My side stays my full
library** (Liked Songs and every playlist I own, private included), and the playlist picker lists all my
owned playlists: those are my own data shown to me, which needs no one's consent, and the useful answer
to "what do they have that I don't" is against everything I have. Nothing of my side reaches the friend:
the friend sees nothing of a compare I run but the read stamp.
| `saveFriendDiff` | as the compare it repeats | nothing: uris go into a playlist on *my* account |
| `queueForFriend` | the friend's stored access token if it has a minute left, never refreshed; one `POST /me/player/queue` | "sent", or a refusal (§6) |

Never returned: when they added a song, which playlist holds it, play counts, listening history, whether
they are playing now, their other friends, their Spotify id, their playlists' Spotify ids (a public
playlist id leads to its owner's profile). In place of a playlist id the browser gets a handle:
HMAC-SHA256 of (reader uid, friend uid, playlist id) under a key HKDF derives from AUTH_SECRET (label
`lazyboy:friend-playlist:v1`), 22 base64url characters; `comparePlaylists` and the save map it back by
recomputing it over the friend's owned public playlists, so a raw id, or the handle of a playlist made
private since, is refused. Lists are capped at 2,000 rows
each in the answer, with the true counts beside them. Every read of the friend (their public playlists' songs, the
playlist list, a playlist) stamps `lo_read_at`/`hi_read_at` on the link, so the friend sees "last
compared with your public playlists: <date>".

**The link is checked twice.** `linkedFriend` runs before the first read and again after the reads
(which take seconds); an unlink or a disabled account in between drops the answer (NOT_LINKED), so a
compare, a playlist list or a save never completes for a pair that stopped being linked during it. A
queued song's POST is preceded by its claim, which re-checks the link, both users' status and DND in
the same statement (§6 step 2).

**A cap per friend.** Each read costs the friend's database a full read, billed to the app's Turso
quota, so `takeFriendRead` counts them in `friend_reads` (in the database, not the per-instance
windows): at most 40 a UTC day per friend, from all their friends together. Past it: "Too many
comparisons with this friend today. Try again tomorrow." The sentence tells a reader that the friend
was read a lot today, possibly by others; it names nobody, and the cap is the friend's protection.
A read is counted only after the 6-hour freshness check passes, so that refusal spends none of
the 40; with the cap spent, a read costs the friend's database one meta row (the freshness stamp).
[Lane 72716: neither refusal opens the friend's database without a bound any more. Before it opens
their store, cross.ts reads their `friend_reads` row in the app database (`friendReadRefusal`): with
today's 40 spent it answers the cap's sentence and opens nothing, so a spent cap costs the friend's
database no row, only the reads already under way when the 40th landed. A read that finds the
friend's scan too old records `stale_at` (`markFriendStale`, which leaves `n` as it is), and for the
next 5 minutes (FRIEND_STALE_RECHECK_MS) every friend's read of them answers the 6-hour sentence
without opening their store: about one meta row per friend every 5 minutes, from all their friends
together, at most 288 a day plus the reads already under way. The cost: a friend whose scan lands
inside those 5 minutes is refused until they pass. No refusal counts toward the 40.]
[Lane 72751: rows read on a local sqld, 180 playlists, 110 owned, 40 of them public with 85 songs each:
a library compare 6,962 (it was 7,246, or 7,606 when the playlist list was not cached), the picker 122 (406
or 766), a playlist compare 298, its handle's match included (577 or 937). The old check read all
of `meta` for its `plsnap` rows.]
[Lane 72764: the same three figures hold. Past 5,000 songs, each further page checks every listed playlist
again: 60,000 songs in 300 playlists read 129,005 rows for the whole compare, its songs in 13 statements. Turso's docs state no limit on an
answer's size (docs.turso.tech, its full-text copy searched Dec 24, 2026); 10 MB is sqld's default.]
[Lane 72766: the 180-playlist store's library compare reads 7,082 rows (3 more for each visible playlist,
on each page); the picker and a playlist compare are unchanged. The 60,000-song compare above reads
142,079.]

No match score, percentage or other metric is computed or shown (Developer Policy III.13, §8). The
comparison's tabs show one count, on the selected tab only: the length of the list on screen, which the
user needs to know whether the 2,000 cap cut it. The three counts are never shown side by side, and no
ratio, percentage or overlap figure is computed; a reader can click through the tabs, so this is the
plain size of each list they act on, not a measure of the two libraries' similarity.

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
| `answerFriendAction(other, number \| null)` | 10 a minute; the row is pending and I am not the asker | linked if the number matches; a wrong one counts, the third deletes the row; null declines |
| `removeFriendAction(other)` | the row includes me | row deleted, the pair's queue rows scrubbed (cancel, decline-after, unlink) |
| `setDoNotDisturbAction(on)` | none (own row) | `friend_prefs`; on drops held songs to me (`dnd`) |
| `compareLibrariesAction(other)` | 10 a minute; `linkedFriend`; the friend's 40 a day | §4 |
| `friendPlaylistsAction(other)` | 10 a minute; `linkedFriend`; the friend's 40 a day | §4 (plus my own owned playlists, from my store) |
| `comparePlaylistsAction(other, mine, theirs)` | 10 a minute; `linkedFriend`; the friend's 40 a day; `theirs` a handle of a playlist they own, `mine` owned by me | §4 |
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
   receiver's DND off, the sender under 10 songs an hour and 30 a day (all receivers), and under 20 of
   the sender's own songs held for this receiver. Zero rows inserted → one read names the reason, sent
   back as a sentence (DND: "<name> isn't taking songs right now"; the limits and the held cap alike:
   "You've sent a lot of songs. Try again later."). The held cap counts per pair, so a sender learns
   nothing about the receiver's other senders; what remains is that 20 of the sender's own songs
   waiting means the receiver has not played anything for a while, which the sender could infer from
   their own sends anyway.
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
   saw a player, through the `(to_uid, status)` index. The tick hands a step this delivery only under
   SIGNUPS=invite with FRIENDS_LINKING on (tick.ts; §10): Vercel's route reads both from its own
   environment, the Zenbook worker SIGNUPS from each lease reply (`signups`) and FRIENDS_LINKING from
   the stamp Vercel's route writes at every ping (app_meta `friends_linking`, read by the worker's own
   claim; lane 72716), never from its tick.env. With the switch off nothing is delivered and held
   songs stay held.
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
   **While delivery is paused, no held song expires** (lane 72716). The rule: the sweep expires held
   songs only when the tick would deliver them, SIGNUPS=invite and FRIENDS_LINKING on (the same two
   checks as tick.ts's; friendSweeps reads both from Vercel's environment, where the daily chores
   run). The 7 days still count from the send, so a song held across a pause longer than that
   expires at the first daily sweep after delivery resumes, which gives the receiver's step until
   that sweep (at most about a day) to deliver it. Chosen over a clock that stops during a pause
   because that needs a column or a record of when the switch moved, and the send limits read
   `created_at`. With the switch off no new song can be queued (linkedFriend answers null), so the
   rows that wait are only those queued before it went off.
   [Lane 72730 (review of 72716 items 2 and 3) replaces two parts of this. The signal: the sweep read
   Vercel's environment while the worker delivers by the `friends_linking` stamp, so a stamp gone
   stale (no ping for 10 minutes, with cron-job.org the only pinger once the Zenbook pinger is
   disabled) stopped delivery and the sweep went on expiring. friendSweeps now expires a held song
   only while SIGNUPS=invite and the stamp is live at the sweep's time by the worker's own rule
   (`on:<ms>` under FRIENDS_LINKING_FRESH_MS old, at most FRIENDS_LINKING_AHEAD_MS ahead; missing,
   old or `off:<ms>` reads as off). The clock: "the 7 days still count from the send" let a pause over
   7 days drop every song at the first sweep after it, and the sender read "didn't open Spotify within
   7 days" for days the receiver could not get it. The 7 days now count from `clock_at` (app schema
   step 8; NULL is `created_at`, and the send limits still read `created_at`). The on ping that
   resumes delivery (stampFriendsLinking writing on over a stamp that was not live) moves every held
   song's clock on by the paused time it lived through, from the stamp's own time (its last on, or
   when it went off) to now, in the same transaction, so two pings cannot move it twice; a song sent
   during the pause starts its 7 days at the resume; and no held song is left with under
   FRIEND_RESUME_GRACE_MS (a day) to go, so the receiver's step gets a day to deliver it before a
   sweep can expire it. A stamp that was missing has no time: only the day of grace applies.]
   [Lane 72737 (review of 72730, three fixes to the clock). (1) The paused time starts when delivery
   stopped: for an on stamp gone stale, its time plus FRIENDS_LINKING_FRESH_MS, since the worker
   delivers by an on stamp until it is 10 minutes old; counting from the stamp's own time credited
   those 10 minutes twice. (2) An off write over a stale on stamp moves every held song's clock on by
   the time since delivery stopped, in the same batch, then writes `off:<now>` as before (so the
   5-minute off hold still counts from the off ping); before, `off:<now>` dropped the on stamp's time,
   and the stretch with no pinger counted against the 7 days. (3) The grace is never longer than the
   pause it follows: a song is left with at least min(a day, the pause) to go, the full day only after
   a missing stamp. Before, every resume topped each held song up to a day, so gaps in the pings at
   least once a day kept held songs from ever expiring.]
   [Lane 72748 (review of 72737): "the pause" in (3) is the whole of it. An off write over a stale on
   stamp now writes `off:<now>:<when delivery stopped>`, and the grace counts from the second time;
   before, it counted from the off write, so a song could be left with minutes after days of pause.
   Every other reader takes the first time, as from `off:<ms>`. And under SIGNUPS=owner, which also
   stops delivery, Vercel's pings stamp off, so the clock stops as it does for the switch; before, they
   stamped on and those days counted against the 7.]

**Do not disturb** (receiver): on, new sends are refused ("<name> isn't taking songs right now") and
held songs to them are dropped (`dnd`), which the sender sees as not delivered. Off by default.

## 7. Deletion, disable, restore, backups

The deletion job's step 1 batch (deletion.ts, shared with `user.mjs --remove`) deletes, while the row is
`deleting`: every `friend_links` row naming the uid, their `friend_codes` and `friend_prefs` rows, and
every `friend_queue` row from or to them, and their `friend_reads` row; step 5 deletes them again
before the row becomes `deleted`.
Their friends' pages lose the link and the songs between them at once.
A disabled, removed, revoked or needs_reconnect user keeps their rows, and `linkedFriend`, the queue
insert and the delivery claim refuse them (status must be `active`), so nothing crosses until they are
active again. The daily sweep also deletes any friend row naming a uid with no `users` row, pending rows
14 days old, and expired codes.

**What the deletion cannot reach:** a playlist a friend saved from a comparison is a playlist on the
friend's own Spotify account; it stays there after an unlink or a deletion. /privacy says so.

**Restore of `lazyboy-app`** (SECURITY.md "Restores"): the copy would revive links, codes and DND choices
undone since it was taken, so the runbook deletes every row of the five friend tables before the pingers
resume. Everyone is unlinked; they link again.

**Backups** (ops/zenbook-backup/backup.py): the app copy deletes every row of the five friend tables
(they name two people, or a friend's choice or activity), with a test that seeds rows and checks them
gone.

## 8. Spotify's terms (fetched Dec 22, 2026: Developer Terms "Last Updated: December 8, 2026";
Developer Policy "Effective as of 7 January, 2027")

- Terms V.4: "For all other Spotify Personal Data obtained through use of the Spotify Platform, you must
  obtain explicit consent from the user who provided the data to us before using it for any purpose
  other than displaying it back to the user on your SDA." Showing A's public playlists to B is such a purpose, so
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
  as a playlist), and compute no match score, percentage, ranking or profile. The tab count: one, on
  the selected tab, the size of the list shown (§4). Risk noted for Rem.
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
true for someone who links (their public playlists are shown to the friend they accepted).

## 10. Rollout

1. The Zenbook backup script (ops/zenbook-backup/backup.py) is reinstalled before the deploy or with
   it. The deploy's first production open runs ensureAppSchema, which creates the five friend tables at
   once, empty; the old backup.py reads table names from sqlite_master and refuses any it does not name,
   so the next nightly copy after the tables exist fails until the new script is in place.
2. Deploy: the production build applies schema step 6 (additive; older code ignores the tables).
   [Lane 72716: and step 7, `friend_reads.stale_at`, additive; older code names the table's other
   columns only.] [Lane 72730: and step 8, `friend_queue.clock_at`, additive the same way; invite.mjs
   is at 8. Two instances applying a step at once: the one whose ALTER finds the column there re-reads
   the version and goes on when the other applied it (ensureAppSchema), so the race no longer costs a
   tick.]
   It also applies user schema 4 (playlists.is_public, additive) to each user's database at its first
   production open. Every stored playlist's flag is unknown until that user's next library scan, so
   until then a friend sees none of their playlists (unknown counts as not public).
3. At the deploy, switch scripts: scripts/invite.mjs checks the app database's exact schema version
   (`schemaGuard`), so this branch's copy (APP_SCHEMA_VERSION 6) refuses the database until step 2 has
   applied step 6, and the old copy (5) refuses it after. [Lane 72716's invite.mjs is at 7: the same
   switch at the deploy that applies step 7.] scripts/user.mjs runs deletion.ts's SQL, which
   names the friend tables, so this branch's `--remove` fails before step 2 (no such table); an old
   `--remove` after it leaves friend rows that the daily sweep's orphan deletes remove.
4. Only after the deploy: the Zenbook tick worker (ops/zenbook-tick) is rebuilt from this branch and
   restarted. Its bundle includes the delivery step, which reads `friend_queue`, so a worker built from
   this branch must not run before step 6 exists; the old worker keeps running meanwhile and delivers
   nothing (held songs then go out only on ticks Vercel's route serves and on immediate sends).
5. `SIGNUPS=invite` must be set (it is, since Phase 4a) or every friend path refuses.
6. Premium: a receiver on a free account can be linked and compared, but cannot receive songs.
7. Development mode: friends are already among the app's allowlisted users; nothing new on Spotify's
   dashboard.

**The switch: `FRIENDS_LINKING`** (identity.ts `friendsLinkingOn`), off unless exactly `on`. It stays
off in production until Rem picks new wording for the /login consent line (consent-line.tsx, which
still says the data "goes nowhere"). Off: `createFriendCodeAction`, `redeemFriendCodeAction` and
accepting in `answerFriendAction` answer "Linking with friends opens soon." on the server (declining,
cancelling, unlinking and Do not disturb still work); `linkedFriend` answers null and `linkedFriends`
an empty list, so no compare, playlist list, save or queue reads anyone else, pairs already linked
included (none exist in production); the Friends page shows "Linking with friends opens soon." in
place of the link controls, disables Accept and each linked pair's Compare controls. Held songs
are not delivered: the tick hands no step its delivery
(TickConfig.friendsLinking), so they stay `held` until the switch is on or the 7-day
sweep expires them [lane 72716: the sweep no longer expires them while the switch is off (§6 step
4), so they stay `held` until the switch is on]. The Zenbook worker takes the switch from Vercel (lane 72716): every call of
`/api/cron/sync`, standby included, stamps app_meta `friends_linking` (`on:<ms>`, rewritten when over
a minute old, or `off`; app-db stampFriendsLinking), and each worker tick's claim reads it in the
batch it already sends. The worker delivers only while the stamp is on and under 10 minutes old
(handoff.ts FRIENDS_LINKING_FRESH_MS), so a switch turned off stops its delivery at the first tick
after the next ping, about a minute, with no lease call; before, it read the lease reply's field,
which it saw only when it renewed a token, up to an hour apart. A deployment that writes no stamp
(one older than this rule) leaves the last one to age out, which reads as off, as an older lease
reply without the field did; so does a stretch of 10 minutes with no ping (both pingers down). The
lease reply still names `friendsLinking` for a worker built before the change. [Lane 72730: off is
now `off:<ms>`, written once when the switch goes off, so it keeps the time delivery stopped (§6 step
4); an on ping does not write over an off stamp under 5 minutes old
(FRIENDS_LINKING_OFF_HOLD_MS), so an instance of the old deployment still pinging during a deploy
that turns the switch off cannot turn it back on, and turning it on waits at most 5 minutes after
the last off ping; and the worker believes an on stamp up to 5 minutes ahead of its clock
(FRIENDS_LINKING_AHEAD_MS, was WORKER_AHEAD_MS's 30 s), so a Zenbook clock a little behind does not
read a fresh stamp as off. The daily sweep's expiry reads the same stamp by the same rule.] Turning it on is the last step of the rollout.
tests/isolation/friends-linking-switch.test.ts covers both states, tests/friends-linking-delivery.test.ts
the delivery on Vercel's step and the worker's.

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

Second review (adversarial, Dec 22, at a5a01209), fixed: friends' playlist ids reached the browser
(handles, §4); the check number was display-only and shown to the accepter (typed, compared in the
UPDATE, 3 tries); the held cap counted all senders and named the receiver's backlog (per pair, the
generic sentence); §10's backup order was wrong (corrected); the playlist list did not stamp the
read; under SIGNUPS=owner the page still read and shipped the friend view, and pending rows showed the
other side's account state (empty view; `otherActive` only on linked rows); compare and save checked
the link once before seconds of reads (checked again after); unlink deleted the rows the send limits
count, and nothing capped reads of one friend across instances (scrubbed rows kept a day;
`friend_reads`); expired codes could sit up to about 2 days while /privacy said 24 hours (deleted on
each make and redeem, and /privacy states the true bound); the rollout order for scripts and the tick
worker (§10); the tab counts (one count, on the selected tab, §4).

Rem's decisions (Dec 23): a friend sees only "every playlist u own thats public" (§4, the disclosure,
/privacy and /terms say exactly that); existing users are not asked to re-accept anything (§2).
