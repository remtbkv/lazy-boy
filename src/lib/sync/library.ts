import "server-only";
import { DeadlineError, SpotifyError, spotifyClient } from "@/lib/spotify";
import type { Track } from "@/lib/spotify/types";
import { type UserStore } from "@/lib/db";
import { likedHead, type LikedRow } from "@/lib/liked-diff";

type Spotify = ReturnType<typeof spotifyClient>;

// Re-fetch the full Liked list at least once a day even when the cheap change-probe
// says nothing moved — a safety net against the rare add+remove-in-one-window that
// leaves count and newest-added_at unchanged.
const LIKED_FULL_MAX_AGE_MS = 24 * 60 * 60 * 1000;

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
  opts: { paceMs?: number; deadline?: number; meId?: string } = {},
): Promise<void> {
  const paceMs = opts.paceMs ?? 0;
  // The cron's rescan stops between playlists at its deadline (multi-user PLAN §7.7): each
  // playlist is committed with its snapshot, so the next rescan skips what this one finished,
  // and the completion stamp waits for a run that reaches the end.
  const late = () => opts.deadline !== undefined && Date.now() >= opts.deadline;
  const known = opts.meId ?? (await store.getMeId());
  const [meId, playlists] = await Promise.all([
    known ? Promise.resolve(known) : sp.me().then((m) => m.id),
    sp.myPlaylistsAll(),
  ]);
  await store.storePlaylists(
    playlists.map((p) => ({
      id: p.id,
      name: p.name,
      ownerId: p.ownerId,
      image: p.image,
      trackCount: p.trackCount,
    })),
    meId,
  );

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
          tracks = await sp.playlistTracks(p.id, { paceMs });
        } catch (e) {
          if (!(e instanceof SpotifyError) || e.status === 429 || e.status === 401) throw e;
          // By position, never the id: the playlist may be a friend's.
          console.warn(`[library] owned playlist ${i + 1} of ${owned.length} skipped: Spotify answered ${e.status}`);
          if (paceMs) await sleep(paceMs);
          processed += p.trackCount;
          onProgress?.(processed, total);
          continue;
        }
        if (await store.storePlaylistTracks(p.id, tracks, p.snapshot, { deferRefresh: true })) arrived = true;
        changed = true;
        if (paceMs) await sleep(paceMs);
      }
      processed += p.trackCount;
      onProgress?.(processed, total);
    }

    // Liked Songs: skip the read when the cheap probe matches, unless the last full check is
    // over a day old. The read starts at the newest page and stops at the first stored like.
    const sig = await store.getLikedSignals();
    const savedAt = await store.getSavedSyncedAt();
    const stale = !savedAt || Date.now() - Date.parse(savedAt) > LIKED_FULL_MAX_AGE_MS;
    if (!cut && (stale || sig.total !== head.total || sig.topAddedAt !== head.topAddedAt)) {
      // A first read (no stamp) is a head read to the end already; a stamp over a day old refetches.
      const daily = !!savedAt && Date.now() - Date.parse(savedAt) > LIKED_FULL_MAX_AGE_MS;
      const written = late() ? null : await syncLiked(sp, store, paceMs, opts.deadline, daily, sig.total);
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
}

/** Liked Songs, sized for a friend with thousands (multi-user PLAN §7.7, scale 3): read from
 *  the newest page until a stored (track, added_at) appears, write what the head shows, and
 *  refetch the whole list only when the count still disagrees (an unlike the head cannot
 *  see). Nothing changed costs one page. `full`: the daily check, which refetches the whole list
 *  (LIKED_FULL_MAX_AGE_MS). Returns the saved_tracks rows written, or null when the
 *  rescan's deadline came first: then nothing is written, and the read starts over next time. */
async function syncLiked(
  sp: Spotify,
  store: UserStore,
  paceMs: number,
  deadline?: number,
  full = false,
  storedTotal?: number,
): Promise<number | null> {
  const late = () => deadline !== undefined && Date.now() >= deadline;
  const stored = await store.readSavedRows();
  const read: Track[] = [];
  const row = (t: Track): LikedRow => ({ trackId: t.id, addedAt: t.addedAt ?? null });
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
    // The daily full check refetches whatever the head shows: an unlike and a skipped song from one
    // shifted read leave the count right, which the head alone never sees (finding 71058-1).
    const v = full ? ({ kind: "refetch" } as const) : likedHead(read.map(row), page.total, stored, page.next === null, storedTotal);
    if (v.kind === "refetch") {
      // The page-through's own first raw page (finding 71051-1); this head read's only when the
      // client did not report it.
      let pageHead: { total: number; topAddedAt: string | null } | null = null;
      const all = await sp
        .savedTracks({ paceMs, deadline, onHead: (h) => { pageHead = h; } })
        .catch((e) => {
          if (e instanceof DeadlineError) return null;
          throw e;
        });
      if (all === null) return null;
      const s = pageHead ?? { total: firstTotal, topAddedAt: firstTop };
      return store.storeSavedTracks(all, { signals: stamp(s, all) });
    }
    if (v.kind === "diff") {
      const up = new Set(v.upserts.map((r) => r.trackId));
      const s = stamp({ total: firstTotal, topAddedAt: firstTop }, read);
      return store.storeSavedDiff(read.filter((t) => up.has(t.id)), v.deletes, s.total, s.topAddedAt);
    }
    cursor = page.next;
    if (late()) return null;
    if (paceMs) await sleep(paceMs);
  }
}
