import "server-only";
import { spotifyClient, SpotifyError } from "@/lib/spotify";
import { FORBIDDEN_PLAYLIST, markPlaylistLeft, ShownError } from "@/lib/spotify/messages";
import { FILL_DEADLINE_MS, FILL_RESEND_MS, UNFOLLOW_DEADLINE_MS } from "@/lib/spotify/service";
import { playlist404 } from "@/lib/missing-playlist";
import { intersect, subtract } from "@/lib/spotify/domain";
import type { Track } from "@/lib/spotify/types";
import { type UserStore } from "@/lib/db";
import { syncLibrary } from "@/lib/sync/library";
import { cleanedName, backupName as makeBackupName } from "@/lib/clean/names";

type Spotify = ReturnType<typeof spotifyClient>;

/** Create one playlist and fill it. A fill that fails unfollows the new playlist and its error goes on, so a failed
 *  clean leaves no playlist the store does not know (finding 71785-4, lane 71790). `began`, Phase 1's start: a
 *  rate-limited add is not sent again past FILL_RESEND_MS after it, so a limit that outlasts it leaves time for the
 *  unfollow (lane 72755); the create and the adds go on to FILL_DEADLINE_MS (lane 72760). */
async function createFilled(sp: Spotify, name: string, uris: string[], began: number): Promise<string> {
  const id = await sp.createPlaylist(name, false, began + FILL_DEADLINE_MS);
  try {
    await sp.addItems(id, uris, began + FILL_DEADLINE_MS, began + FILL_RESEND_MS);
  } catch (e) {
    await unfollow(sp, id, began, e);
    throw e;
  }
  return id;
}

/** Best effort: the clean's own error, `why`, is the answer, marked when the playlist stays so startCleanAction's
 *  fail() says so. The refusal itself is logged by Service.unfollowPlaylist. */
async function unfollow(sp: Spotify, id: string, began: number, why: unknown): Promise<void> {
  try {
    await sp.unfollowPlaylist(id, began + UNFOLLOW_DEADLINE_MS);
  } catch {
    markPlaylistLeft(why);
  }
}

/** What Clean answers before the library's first full scan has finished (cleanPhase1). */
export const LIBRARY_NOT_READY = "Your library is still loading. Try Clean again in a few minutes.";

// Everything Phase 2 needs to reconcile the playlists Phase 1 created.
export type CleanContext = {
  targetId: string;
  name: string; // "Cleaned: X"
  cleanedId: string;
  backupId: string | null;
  backup: boolean;
  backupName: string; // "Dupes removed from: X"
  kept: Track[]; // exactly what Phase 1 wrote to the cleaned playlist (target order)
  removed: Track[]; // exactly what Phase 1 wrote to the backup (dupes at clean time)
  began?: number; // Phase 1's start (epoch ms): Phase 2 runs in the same invocation, under its one time limit
};

export type CleanResult = {
  id?: string;
  name: string;
  kept: number;
  removed: number;
  /** In-playlist duplicate copies collapsed by the clean (they go nowhere — the kept copy
   *  stays). Surfaced so the user isn't told "0 removed" when a track count dropped
   *  (wave-3 adversarial review, K2). */
  deduped?: number;
  /** The target's local files and podcast episodes, which "Cleaned: X" cannot hold; absent when
   *  the stored copy is of another snapshot (71740 For Rem 6). */
  leftOut?: number;
  backupId?: string;
  // True when nothing was a duplicate — no "Cleaned: …" playlist was created.
  unique?: boolean;
  /** When the library scan this clean checked against finished (library_synced_at), for the
   *  message's "as of 12 min ago" (Rem's call 8 A, Dec 23, 2026; 7994-1). */
  scannedAt?: string;
};

export type ReconcileResult = {
  changed: boolean;
  name: string;
  added: number;
  removed: number;
};

// Phase 1: clean from the (possibly stale) DB index and return immediately. Creates
// "Cleaned: X" (tracks not saved elsewhere) and, if backing up, "Dupes removed from:
// X". The library read is pure DB — fast — so this is near-instant on a warm index.
export async function cleanPhase1(
  sp: Spotify,
  store: UserStore,
  targetId: string,
  backup: boolean,
): Promise<{ result: CleanResult; ctx: CleanContext | null }> {
  const began = Date.now();
  // Before the first full scan has finished there is no index to clean against, and building
  // one here was a second, unpaced full scan inside the action beside the paced first one (the
  // client kick's or the cron's), which the person waited on (lane 71740 A7). Refuse instead;
  // the first scan stamps library_synced_at when it reaches the end.
  const scannedAt = await store.getLibrarySyncedAt();
  if (!scannedAt) throw new ShownError(LIBRARY_NOT_READY);

  // The target's reads only: a 403 there is another account's playlist in development mode (the
  // dock's picker lists followed ones, whose tracks the scan never caches), and the toast was
  // Spotify's raw body (finding 71785-8). A 404 there is a deleted playlist when the app knew it
  // (Rem's call 3; lib/missing-playlist.ts). The writes below keep their own errors, which
  // startCleanAction's fail() turns into a sentence.
  const forbidden = async (e: unknown): Promise<never> => {
    if (e instanceof SpotifyError && e.status === 403) throw new SpotifyError(403, FORBIDDEN_PLAYLIST);
    if (e instanceof SpotifyError && e.status === 404) throw await playlist404(store, targetId, e);
    throw e;
  };
  const target = await sp.playlist(targetId).catch(forbidden);
  let targetTracks = await store.getPlaylistTracks(targetId);
  // The entries the copy cannot hold (71740 For Rem 6): counted on a fresh read; from a stored
  // copy of the same snapshot, every entry Spotify lists that the copy lacks; unknown otherwise.
  let leftOut: number | undefined;
  if (targetTracks.length === 0) {
    const read = await sp.playlistTracksCounted(targetId).catch(forbidden);
    targetTracks = read.tracks;
    leftOut = read.leftOut;
    if (targetTracks.length) await store.storePlaylistTracks(targetId, targetTracks, target.snapshot);
  } else if (target.snapshot && (await store.getPlaylistSnapshot(targetId)) === target.snapshot) {
    leftOut = Math.max(0, target.trackCount - targetTracks.length);
  }

  // Other cleaned playlists count as library (so a song kept in an earlier clean is purged
  // here); only this target's own "Cleaned: <name>" output is excluded — see getLibraryTracks.
  const library = await store.getLibraryTracks(targetId, target.name);
  const kept = subtract(targetTracks, library);
  const removed = intersect(targetTracks, library);

  const name = cleanedName(target.name);
  const backupName = makeBackupName(target.name);

  // Nothing's a duplicate AND nothing collapses internally → don't create a redundant
  // full-copy "Cleaned: X"; the caller just tells the user the playlist is unique. The
  // second test matters: `kept`/`removed` are deduped, so a playlist whose only defect is
  // the same song twice used to hit removed=0 and be reported "unique" while the duplicate
  // stayed (audit 2026-08-19 wave 2, A5) — the clean also dedupes, so run it.
  if (removed.length === 0 && kept.length === targetTracks.length) {
    return {
      result: { name, kept: kept.length, removed: 0, unique: true, scannedAt },
      ctx: null,
    };
  }

  // A fill that fails unfollows what this clean created, so a failed clean leaves no playlist
  // the store does not know (finding 71785-4). The target is never written, so nothing is lost.
  const cleanedId = await createFilled(sp, name, kept.map((t) => t.uri), began);

  let backupId: string | null = null;
  if (backup && removed.length > 0) {
    try {
      backupId = await createFilled(sp, backupName, removed.map((t) => t.uri), began);
    } catch (e) {
      await unfollow(sp, cleanedId, began, e);
      throw e;
    }
  }

  const deduped = targetTracks.length - kept.length - removed.length;
  return {
    result: {
      id: cleanedId,
      name,
      kept: kept.length,
      removed: removed.length,
      deduped: deduped > 0 ? deduped : undefined,
      leftOut: leftOut ? leftOut : undefined,
      backupId: backupId ?? undefined,
      scannedAt,
    },
    ctx: { targetId, name, cleanedId, backupId, backup, backupName, kept, removed, began },
  };
}

// Phase 2: refresh the index + the target from Spotify, recompute the correct result,
// and reconcile the cleaned playlist to match (exact-mirror). Fixes both directions of
// staleness — wrongly-removed songs go back at their right position; wrongly-kept songs
// come out (and the backup is mirrored to the true removed set). It matches songs only: a
// reorder of the target after the scan is not carried into the cleaned copy (Rem's call 8 A,
// Dec 23, 2026, 71013-1), and Phase 1's message names the scan's age instead (scannedAt).
export async function reconcileClean(
  sp: Spotify,
  store: UserStore,
  ctx: CleanContext,
): Promise<ReconcileResult> {
  const began = ctx.began ?? Date.now();
  await syncLibrary(sp, store);
  const target = await sp.playlist(ctx.targetId);
  const targetFresh = await sp.playlistTracks(ctx.targetId);
  // An empty target (emptied on Spotify in the seconds this runs) would mirror into taking
  // every kept song out of "Cleaned: X" and replacing the backup with nothing; both stay as
  // Phase 1 wrote them (finding 71785-9).
  if (targetFresh.length === 0) return { changed: false, name: ctx.name, added: 0, removed: 0 };
  await store.storePlaylistTracks(ctx.targetId, targetFresh, target.snapshot);

  // Exclude this clean's own output by ID, not just name: a rename between phases or a
  // name clamp made the name-based exclusion miss, and the reconcile then counted the
  // cleaned playlist's own tracks as "saved elsewhere" — emptying it (audit wave 2, A1/A2).
  const libraryFresh = await store.getLibraryTracks(ctx.targetId, target.name, [
    ctx.cleanedId,
    ctx.backupId ?? "",
  ]);
  const keptFresh = subtract(targetFresh, libraryFresh);
  const removedFresh = intersect(targetFresh, libraryFresh);

  // Diff the correct result against what Phase 1 actually wrote.
  const toAdd = subtract(keptFresh, ctx.kept); // wrongly removed → put back
  const toRemove = subtract(ctx.kept, keptFresh); // wrongly kept → take out

  if (toRemove.length) await sp.removeItems(ctx.cleanedId, toRemove.map((t) => t.uri));

  // Re-insert each at its index in the correct (target) order. Ascending, so each
  // insert lands before the not-yet-inserted ones shift it.
  const idxByUri = new Map(keptFresh.map((t, i) => [t.uri, i] as const));
  const adds = [...toAdd].sort((a, b) => (idxByUri.get(a.uri) ?? 0) - (idxByUri.get(b.uri) ?? 0));
  for (const t of adds) {
    await sp.addItemsAt(ctx.cleanedId, [t.uri], idxByUri.get(t.uri) ?? 0);
  }

  // Exact-mirror the backup to the true removed set (so nothing sits in both the
  // cleaned playlist and the backup). Only when it CHANGED: replaceItems is a
  // clear-then-refill, and running it unconditionally opened an empty-backup window on
  // every reconcile — a throw between the clear and the refill left the backup empty for
  // nothing (audit 2026-08-19 wave 2, A7).
  const backupChanged =
    subtract(removedFresh, ctx.removed).length > 0 ||
    subtract(ctx.removed, removedFresh).length > 0;
  if (ctx.backup && backupChanged) {
    if (ctx.backupId) {
      await sp.replaceItems(ctx.backupId, removedFresh.map((t) => t.uri));
    } else if (removedFresh.length) {
      // Phase 1 found no dupes (no backup made), but the refresh did — create it now.
      const id = await createFilled(sp, ctx.backupName, removedFresh.map((t) => t.uri), began);
      // The scan above ran before this create, so write the grid's row now, as
      // recordNewPlaylist (actions.ts) does for Phase 1's two. Best-effort: the backup
      // exists on Spotify either way and the next scan records it (finding 70170-1).
      try {
        const me = await store.getMeId();
        await store.upsertStoredPlaylist({ id, name: ctx.backupName, ownerId: me, image: null, trackCount: removedFresh.length });
      } catch {
        /* next sync picks it up */
      }
    }
  }

  return {
    changed: toAdd.length > 0 || toRemove.length > 0,
    name: ctx.name,
    added: toAdd.length,
    removed: toRemove.length,
  };
}
