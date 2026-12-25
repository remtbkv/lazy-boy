import "server-only";
import { randomUUID } from "node:crypto";
import { DeadlineError, SpotifyError, spotifyClient } from "@/lib/spotify";
import type { Playlist, Track } from "@/lib/spotify/types";
import { readBeforeList, UNVOUCHED, type StoredPlaylist, type UserStore } from "@/lib/db";
import { likedFillRead, likedFillStep, likedHead, newLikedFill, type LikedFill, type LikedRow } from "@/lib/liked-diff";

type Spotify = ReturnType<typeof spotifyClient>;

// Re-fetch the full Liked list at least once a day even when the cheap change-probe
// says nothing moved — a safety net against the rare add+remove-in-one-window that
// leaves count and newest-added_at unchanged.
const LIKED_FULL_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// A playlist read begun before the rescan's deadline may page on this long past it, then stops
// between pages with nothing written for that playlist. The cron's deadline is 20 s into the tick
// (tick.ts replyMs) and its function dies at 60 s (cron/sync maxDuration), so a read stops by 50 s
// and leaves 10 s to end the scan; without a stop, a 100-page playlist begun near the deadline ran
// into the kill with nothing committed (lane 71769, 71740 A10).
const READ_PAST_DEADLINE_MS = 30_000;
// The snapshot re-read after a public playlist's tracks shares that stop, and is not begun with less
// than this left before it: cut short it confirms nothing (lane 72748).
const CONFIRM_MIN_MS = 2_000;
// While stored tracks wait to be vouched for (below), the track reads stop this much sooner, so a cut
// one leaves time to ask for the snapshot (lane 72764).
const VOUCH_RESERVE_MS = 5_000;

// Build/refresh the persistent library index the clean reads from: the playlist list,
// each OWNED playlist's tracks (only re-fetched when its snapshot_id changed), and
// Liked Songs (only re-read when the cheap count/newest-added probe shifts, or daily). One
// `/me/playlists` sweep hands us every snapshot_id, so a steady-state run usually
// costs that sweep + a one-item Liked probe and nothing else.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The client kick's scan and the cron's rescan: every Spotify call at least 500 ms after the
 *  last, so one scan sends at most 60 in any 30 s (lane 71750, 71735 row 7; the busiest 30 s the
 *  app has run without a 429 held 56, PLAN §7.1). Both pass it as the client's pace and as
 *  syncLibrary's `paceMs`. */
export const LIBRARY_SCAN_PACE_MS = 500;

/** One /me/playlists entry as the store keeps it. Only Spotify's explicit true is public and only
 *  an explicit false is not collaborative; a missing value stays unknown, which friends treat as
 *  not shareable (docs/FRIENDS.md §4). `snapshot` is the list's snapshot_id, which friends compare
 *  with the snapshot the stored tracks were read at (lane 72730). */
export function storedPlaylistOf(p: Playlist): StoredPlaylist {
  const pub = (p as { public: boolean | null }).public;
  const collab = (p as { collaborative: boolean | null }).collaborative;
  return {
    id: p.id,
    name: p.name,
    ownerId: p.ownerId,
    image: p.image,
    trackCount: p.trackCount,
    isPublic: pub === true ? true : pub === false ? false : null,
    collaborative: collab === true ? true : collab === false ? false : null,
    snapshot: p.snapshot ?? null,
  };
}

export async function syncLibrary(
  sp: Spotify,
  store: UserStore,
  // Reports songs looked through so far / total songs across the owned library + Liked.
  onProgress?: (processed: number, total: number) => void,
  // `paceMs`: pause this long after each *actual* playlist-track fetch and between the pages
  // of a long read. Background syncs pass a small value so the burst stays under Spotify's
  // limit and never trips the shared 429 cooldown (which would freeze now-playing/navigation).
  // Interactive callers (clean) leave it 0 for speed.
  // `meId`: the user's Spotify id, from their users row (the cron's claim). Without it the
  // scan uses the me_id an earlier scan stored, and asks `/me` only when there is neither:
  // `/me` sits in recently-played's scarce bucket (multi-user PLAN §7.1, §7.7).
  // `renew`: the scan lease's renewal (takeScanLease), asked before each write; false stops the
  // scan there, as the deadline does.
  opts: { paceMs?: number; deadline?: number; meId?: string; renew?: () => Promise<boolean> } = {},
): Promise<boolean> {
  const paceMs = opts.paceMs ?? 0;
  // The cron's rescan stops between playlists at its deadline (multi-user PLAN §7.7): each
  // playlist is committed with its snapshot, so the next rescan skips what this one finished,
  // and the completion stamp waits for a run that reaches the end.
  const late = () => opts.deadline !== undefined && Date.now() >= opts.deadline;
  const held = async () => !opts.renew || (await opts.renew());
  const known = opts.meId ?? (await store.getMeId());
  // Before the list is read: the time a friend's view of its public flags counts from (below), and
  // which stored tracks the list can vouch for (storePlaylists, lane 72751).
  const listedAt = new Date().toISOString();
  const [meId, playlists] = await Promise.all([
    known ? Promise.resolve(known) : sp.me().then((m) => m.id),
    sp.myPlaylistsAll(),
  ]);
  await store.storePlaylists(playlists.map(storedPlaylistOf), meId, { listedAt });

  // Probe Liked up front so we know the full song total for progress.
  const head = await sp.savedTracksHead();
  const owned = playlists.filter((p) => p.ownerId === meId);
  const total = owned.reduce((n, p) => n + p.trackCount, 0) + head.total;
  let processed = 0;
  onProgress?.(0, total);

  // Only owned playlists feed the library union; re-fetch tracks just for the ones
  // whose snapshot_id changed since we last cached them. Either way every playlist's
  // songs count toward "looked through". Every stored snapshot comes in one read.
  // Track whether anything in the library actually changed this run, so the expensive
  // derived-index rebuilds below only fire when needed (not every hourly steady-state sync).
  const snapshots = await store.getPlaylistSnapshots();
  // Lane 72764: tracks a visit stored at the listed snapshot too close to a list read for that list to
  // vouch for them (storePlaylists marks them UNVOUCHED). This list does when they were read before it;
  // the rest wait, by the stamp they carry, for the re-read below or the pass after it.
  const waiting = new Map<string, { snapshot: string; stamp: string }>();
  for (const { id, snapshot } of owned) {
    if (!snapshot || snapshots.get(id) !== UNVOUCHED + snapshot) continue;
    const stamp = await store.getUnvouchedStamp(id, snapshot);
    if (!stamp) continue;
    if (readBeforeList(stamp, listedAt) && (await held()) && (await store.vouchPlaylistTracks(id, snapshot, stamp))) {
      snapshots.set(id, snapshot);
    } else waiting.set(id, { snapshot, stamp });
  }
  const stop = opts.deadline === undefined ? undefined : opts.deadline + READ_PAST_DEADLINE_MS;
  const readDeadline = stop === undefined || waiting.size === 0 ? stop : stop - VOUCH_RESERVE_MS;
  let changed = false;
  let cut = false;
  // A song's duration landed in a playlist writer below. The writer leaves the totals and Home
  // payload refresh to us, so one sync over K such playlists pays one full plays scan, not K
  // (finding 8150-2). In `finally`: the playlists already written keep their new snapshots, so a
  // sync that throws later would never see those arrivals again. When the sync threw, a refresh
  // that also throws is logged and the sync's error is the one the caller sees: the cron tick
  // reads a SpotifyError 429 as a rate-limit skip, not a failure (finding 8176-1).
  let arrived = false;
  let threw = false;
  try {
    for (const [i, p] of owned.entries()) {
      if (!p.snapshot || snapshots.get(p.id) !== p.snapshot) {
        if (late()) {
          cut = true;
          break;
        }
        // One playlist Spotify answers with an error every time (a 5xx, a 404, a malformed page)
        // must not end every scan there: it keeps its stored rows and snapshot, so the next scan
        // tries it again, and the rest of the library, Liked and the stamp still land (lane 71805,
        // audit 71804 F2). A 429 or a 401 still stops the scan, as does anything not Spotify's answer.
        let tracks: Track[];
        try {
          // Begun before the rescan's deadline, the read may page on 30 s past it, by 50 s into a tick
          // whose function dies at 60 s; then the scan ends cut with nothing written for it (lane 71769,
          // 71740 A10).
          tracks = await sp.playlistTracks(p.id, { paceMs, deadline: readDeadline });
        } catch (e) {
          if (e instanceof DeadlineError) {
            cut = true;
            break;
          }
          if (!(e instanceof SpotifyError) || e.status === 429 || e.status === 401) throw e;
          // By position, never the id: the playlist may be a friend's.
          console.warn(`[library] owned playlist ${i + 1} of ${owned.length} skipped: Spotify answered ${e.status}`);
          if (paceMs) await sleep(paceMs);
          processed += p.trackCount;
          onProgress?.(processed, total);
          continue;
        }
        // Lane 72737: the list's snapshot was read before these tracks, so an edit in between (made
        // private, then a song added) leaves them newer than it, and friends/cross.ts would serve them
        // as the version the list saw public. For a playlist the list reports public, the snapshot is
        // read again: the same one means the tracks are that version (`confirmed`). Another one drops
        // `plsnap` (`confirmed` false) and the next scan reads it again. A failed read, or none, leaves it
        // undefined: the tracks are marked UNVOUCHED, and the next list that still reports the snapshot
        // vouches for them (lane 72766). A 429 or a 401 stops the scan, as it does for the tracks read.
        // Lane 72748: it ends by the tracks read's own stop; without one, the patient client's retries on
        // a hanging answer took it past the function's 60 s and the tracks were lost.
        let confirmed: boolean | undefined;
        const timeToConfirm = readDeadline === undefined || Date.now() + CONFIRM_MIN_MS <= readDeadline;
        if (p.snapshot && storedPlaylistOf(p).isPublic === true && timeToConfirm) {
          try {
            const at = await sp.playlistSnapshot(p.id, { deadline: readDeadline });
            if (at !== null) confirmed = at === p.snapshot;
          } catch (e) {
            if (e instanceof SpotifyError && (e.status === 429 || e.status === 401)) throw e;
          }
        }
        if (!(await held())) {
          cut = true;
          break;
        }
        if (await store.storePlaylistTracks(p.id, tracks, p.snapshot, { deferRefresh: true, confirmed })) arrived = true;
        waiting.delete(p.id);
        changed = true;
        if (paceMs) await sleep(paceMs);
      }
      processed += p.trackCount;
      onProgress?.(processed, total);
    }

    // Lane 72764: a waiting playlist whose re-read failed or was cut. If Spotify still reports the
    // snapshot, the stored tracks are that version (vouchPlaylistTracks), and one call says so. Failing
    // that too, the playlist stays hidden until the next scan, whose list vouches for it (above). Lane
    // 72766: a 429 or a 401 ends these calls, not the scan, which stamps what it stored as it would
    // without them.
    for (const [id, w] of waiting) {
      if (stop !== undefined && Date.now() + CONFIRM_MIN_MS > stop) break;
      let same = false;
      try {
        same = (await sp.playlistSnapshot(id, { deadline: stop })) === w.snapshot;
      } catch (e) {
        if (e instanceof SpotifyError && (e.status === 429 || e.status === 401)) break;
      }
      if (!same) continue;
      if (!(await held())) {
        cut = true;
        break;
      }
      await store.vouchPlaylistTracks(id, w.snapshot, w.stamp);
    }

    // Liked Songs: skip the read when the cheap probe matches, unless the last full check is
    // over a day old. The read starts at the newest page and stops at the first stored like. A read
    // an earlier rescan could not finish carries on (`liked_fill`, lane 71812, 71740 A5).
    const sig = await store.getLikedSignals();
    const savedAt = await store.getSavedSyncedAt();
    const stale = !savedAt || Date.now() - Date.parse(savedAt) > LIKED_FULL_MAX_AGE_MS;
    const fill = await store.getLikedFill();
    if (!cut && (fill || stale || sig.total !== head.total || sig.topAddedAt !== head.topAddedAt)) {
      // A first read (no stamp) reads the whole list already; a stamp over a day old reads it again.
      const daily = !!savedAt && Date.now() - Date.parse(savedAt) > LIKED_FULL_MAX_AGE_MS;
      const written = late() ? null : await syncLiked(sp, store, { paceMs, late, held }, fill, daily, sig.total);
      if (written === null) cut = true;
      else if (written > 0) changed = true;
    }
    processed += head.total;
    onProgress?.(processed, total);
  } catch (e) {
    threw = true;
    throw e;
  } finally {
    if (arrived) {
      const refresh = store.refreshAfterDurationArrivals();
      if (threw) await refresh.catch((e) => console.error("[library-sync] refresh after a failed sync failed", e));
      else await refresh;
    }
  }

  // Refresh the cached unique-song count ONLY when the library actually changed — running
  // derived-index rebuilds on every steady-state hourly sync burned Turso row writes for
  // no benefit.
  if (changed) {
    await store.recomputeUniqueSongCount();
    // A library sync rewrites tracks' duration_ms, an input of the all-time hours — the
    // old triggers (plays landing, the daily heal) missed it, so a played track whose
    // duration arrived late kept its 10-min fallback in the totals (audit 2026-08-19,
    // T2.2). THROTTLED variant: `changed` fires on any snapshot move (a reorder counts),
    // and the unthrottled recompute made every 30-min cron scan pay a full plays scan on
    // top (wave-2 adversarial review, finding L).
    await store.maybeRecomputeAllTimeStats();
  }

  if (!cut) await store.setLibrarySyncedAt();
  // Lane 72716: a scan cut at its deadline, a lost lease or an unfinished Liked read still stored
  // the playlist list, public flags included, and what it finished; only a scan that threw (a 429,
  // a 401, a store failure) stops before here. Friends are served while this or the stamp above is
  // under 6 hours old (friends/cross.ts), so a user whose every scan is cut (a playlist too long
  // to read in one tick, a Liked fill of thousands) stays readable by their friends.
  await store.setLibraryListedAt(listedAt);
  return !cut;
}

/** The scan lease's hold: a holder that has not renewed in this long has lost it. Each write
 *  renews it; the longest gap is one playlist's read (a 10,000-track playlist is 100 pages, about
 *  45 s at the background pace). A dead holder's lease costs at most this, under the cron's
 *  10-minute retry. */
export const SCAN_HOLD_MS = 5 * 60_000;

export type ScanLease = { renew: () => Promise<boolean>; release: () => Promise<void> };

/** The user's library scan lease (PLAN §7.7 `library_scan_attempt_at`, 71740 A6), or null while
 *  another scan holds it: the client's kick and the cron's rescan both take it first. */
export async function takeScanLease(store: UserStore): Promise<ScanLease | null> {
  const holder = randomUUID();
  if (!(await store.claimLibraryScan(holder, Date.now(), SCAN_HOLD_MS))) return null;
  return {
    renew: () => store.renewLibraryScan(holder, Date.now()),
    release: () => store.releaseLibraryScan(holder),
  };
}

export type ScanOutcome = "done" | "cut" | "busy";

/** syncLibrary under the lease: "busy" (no Spotify call) while another scan holds it, else "done"
 *  when the scan reached the end, "cut" when its deadline or a lost lease stopped it. */
export async function leasedSyncLibrary(
  sp: Spotify,
  store: UserStore,
  lease: ScanLease | null,
  onProgress?: (processed: number, total: number) => void,
  opts: { paceMs?: number; deadline?: number; meId?: string } = {},
): Promise<ScanOutcome> {
  if (!lease) return "busy";
  try {
    return (await syncLibrary(sp, store, onProgress, { ...opts, renew: lease.renew })) ? "done" : "cut";
  } finally {
    await lease.release().catch(() => {});
  }
}

type LikedRun = { paceMs: number; late: () => boolean; held: () => Promise<boolean> };

const likedRow = (t: Track): LikedRow => ({ trackId: t.id, addedAt: t.addedAt ?? null });
const LIKED_PAGE = 50;
const likedAt = (offset: number) => `/me/tracks?limit=${LIKED_PAGE}&offset=${offset}`;

/** Liked Songs, sized for a friend with thousands (multi-user PLAN §7.7, scale 3): read from
 *  the newest page until a stored (track, added_at) appears, write what the head shows, and
 *  read the whole list again only when the count still disagrees (an unlike the head cannot
 *  see). Nothing changed costs one page. `full`: the daily check, which reads the whole list again
 *  (LIKED_FULL_MAX_AGE_MS). A whole-list read (a first scan, either re-read, or a head the
 *  deadline cut) writes page by page and resumes at the next rescan (fillLiked, lane 71812).
 *  Returns the saved_tracks rows written, or null when the deadline or a lost lease stopped it
 *  first. */
async function syncLiked(
  sp: Spotify,
  store: UserStore,
  run: LikedRun,
  fill: LikedFill | null,
  full = false,
  storedTotal?: number,
): Promise<number | null> {
  const stored = await store.readSavedRows();
  if (fill || full || stored.length === 0) return fillLiked(sp, store, run, fill, stored);
  const read: Track[] = [];
  // The stamp is Spotify's raw total and raw item 0's added_at, in savedTracksHead's terms, not
  // counts off the normalized list: an item normTrack drops (a local file, an episode) made the two
  // differ forever and every sync re-read Liked (finding 71012-1). A song read twice means a like
  // or unlike shifted the pages mid-read, so another may have been skipped; a like and its undo
  // leave the total and the top as they were, so the stamp's total is one no probe returns and the
  // next sync re-reads (finding 71058-2).
  const stamp = (s: { total: number; topAddedAt: string | null }, tracks: Track[]) =>
    new Set(tracks.map((t) => t.id)).size !== tracks.length ? { ...s, total: -1 } : s;
  // The stamp's total and top both come from the first page read, so they describe one moment: a
  // later page's total, after an unlike landed between the pages, matched the next probe and left
  // the list stored as read, a song skipped and the unliked one kept (finding 71053-2's re-read).
  let firstTop: string | null | undefined;
  let firstTotal: number | undefined;
  for (let cursor: string | null = null; ; ) {
    const page = await sp.savedTracksPage(cursor);
    if (firstTop === undefined) firstTop = page.topAddedAt;
    if (firstTotal === undefined) firstTotal = page.total;
    read.push(...page.tracks);
    const v = likedHead(read.map(likedRow), page.total, stored, page.next === null, storedTotal);
    if (v.kind === "refetch") return fillLiked(sp, store, run, null, stored);
    if (v.kind === "diff") {
      if (!(await run.held())) return null;
      const up = new Set(v.upserts.map((r) => r.trackId));
      const s = stamp({ total: firstTotal, topAddedAt: firstTop }, read);
      return store.storeSavedDiff(read.filter((t) => up.has(t.id)), v.deletes, s.total, s.topAddedAt);
    }
    cursor = page.next;
    if (run.late()) {
      // The head read so far is the list's first pages: keep it as an open read.
      if (!(await run.held())) return null;
      const step = likedFillStep(newLikedFill(firstTotal ?? page.total, firstTop ?? null), stored, read.map(likedRow), 0, false);
      const up = new Set(step.upserts.map((r) => r.trackId));
      await store.storeLikedFillPage(read.filter((t) => up.has(t.id)), step.deletes, step.fill, false, read);
      return null;
    }
    if (run.paceMs) await sleep(run.paceMs);
  }
}

/** The whole Liked list, page by page from where the open read (`fill`) stopped, each page written
 *  with the read's progress (lane 71812, 71740 A5). A resumed page starts one row early: that row
 *  was read already unless rows moved up (an unlike above it), and then the read steps back a page
 *  until it meets one, so nothing is skipped. A like during the read pushes rows down, which only
 *  re-reads them; the likes themselves are the next head read's, since the read stamps the list's
 *  newest added_at from when it began. */
async function fillLiked(sp: Spotify, store: UserStore, run: LikedRun, open: LikedFill | null, stored: LikedRow[]): Promise<number | null> {
  let fill = open;
  const rows = new Map(stored.map((r) => [r.trackId, r]));
  let written = 0;
  // A page of one row would be the overlap row alone and never move on: then the next page starts
  // where the read stopped, without the overlap (Spotify's pages hold 50; a guard, not a path).
  let overlap = true;
  for (;;) {
    if (run.late()) return null;
    const back = overlap && fill !== null && fill.offset > 0;
    let from = fill ? fill.offset - (back ? 1 : 0) : 0;
    let page = await sp.savedTracksPage(likedAt(from));
    while (back && fill && from > 0 && !(page.tracks[0] && likedFillRead(fill, likedRow(page.tracks[0])))) {
      if (run.paceMs) await sleep(run.paceMs);
      from = Math.max(0, from - (LIKED_PAGE - 1));
      page = await sp.savedTracksPage(likedAt(from));
    }
    // Its first page's raw total and top, as savedTracksHead reports them (71012-1, 71051-1).
    fill ??= newLikedFill(page.total, page.topAddedAt);
    const last = page.next === null;
    // An empty page that is not the end would be read again forever: stop, keep the read open.
    if (page.tracks.length === 0 && !last) return null;
    const step = likedFillStep(fill, [...rows.values()], page.tracks.map(likedRow), from, last);
    if (!(await run.held())) return null;
    const up = new Set(step.upserts.map((r) => r.trackId));
    written += await store.storeLikedFillPage(page.tracks.filter((t) => up.has(t.id)), step.deletes, step.fill, last, page.tracks);
    for (const id of step.deletes) rows.delete(id);
    for (const r of step.upserts) rows.set(r.trackId, r);
    if (last) return written;
    overlap = page.tracks.length > 1;
    fill = step.fill;
    if (run.paceMs) await sleep(run.paceMs);
  }
}
