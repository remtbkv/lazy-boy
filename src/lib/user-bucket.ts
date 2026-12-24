// Per-user limits on the calls one person's tab could run away with (docs/multi-user/PLAN.md §6.6,
// security R13): a fixed window per (limit name, uid), in this process. With Fluid compute few
// instances serve everyone, so an in-process count catches a stuck tab cheaply; it does not stop a
// determined user spreading calls across instances (that answer is `user.mjs --disable`).
// `/api/playlists/[id]/tracks`, `searchPlaysAction`, `/api/sync`'s loads, `/api/now-playing?fresh=1`
// (ten a minute each), the player actions in actions.ts (thirty a minute, shared), its library actions
// (ten a minute, shared) and Save Queue (two per five minutes) use it.
import "server-only";
import type { Uid } from "@/lib/identity";

// Each window keeps its own length, and the prune reads it: pruning by the caller's length let any
// 60-s limit's call wipe Save Queue's five-minute windows after 60 s (lane 71751 B1).
type Window = { start: number; count: number; windowMs: number };
const windows = new Map<string, Window>();

/** True when this call fits in `uid`'s window for `name`; false means refuse it. */
export function allowUserCall(name: string, uid: Uid, now: number, limit: number, windowMs: number): boolean {
  const key = `${name}:${uid}`;
  const w = windows.get(key);
  if (!w || now - w.start >= windowMs) {
    for (const [k, x] of windows) if (now - x.start >= x.windowMs) windows.delete(k);
    windows.set(key, { start: now, count: 1, windowMs });
    return true;
  }
  if (w.count >= limit) return false;
  w.count++;
  return true;
}

/** Tests only. */
export function clearUserBuckets(): void {
  windows.clear();
}

/** §6.6: `/api/playlists/[id]/tracks`, ten a minute per user per instance (01b S13). */
export const PLAYLIST_TRACKS_LIMIT = { limit: 10, windowMs: 60_000 } as const;

/** The playlist page's header read for a playlist with no stored row, the same ten a minute in a
 *  window of its own (review of lane 72721, item 5). */
export const PLAYLIST_HEADER_LIMIT = PLAYLIST_TRACKS_LIMIT;

/** §6.6: `searchPlaysAction`, an unindexable LIKE per call: ten a minute per user per instance. */
export const SEARCH_PLAYS_LIMIT = { limit: 10, windowMs: 60_000 } as const;

/** §6.6, security R13: every player action of one user shares one window. Thirty a minute is past
 *  a person queueing an album track by track, and a stuck tab reaches it within seconds. */
export const PLAYER_LIMIT = { limit: 30, windowMs: 60_000 } as const;

/** §6.6: `/api/sync`'s loads (a page load or a return to the tab), each a /me/player probe: ten a
 *  minute per user per instance; past that a load waits like the tab's timer. */
export const OPEN_APP_LOAD_LIMIT = { limit: 10, windowMs: 60_000 } as const;

/** `/api/now-playing?fresh=1`, which skips the memo: ten a minute per user per instance. Past it
 *  the request reads as a plain poll, so the memo answers (lane 71750, 71735 row 3). */
export const FRESH_NOW_PLAYING_LIMIT = { limit: 10, windowMs: 60_000 } as const;

/** Merge, Subtract's preview, Save diff, Save to Liked and Remove from playlist in actions.ts, one
 *  shared window: ten a minute per user per instance, as the others (lane 71805, audit 71804 F6). */
export const LIBRARY_WRITE_LIMIT = { limit: 10, windowMs: 60_000 } as const;

/** `saveQueueAction`, whose walk sends two player calls per queued song (up to ~210): two per
 *  five minutes per user per instance (lane 71750, 71735 row 4). */
export const SAVE_QUEUE_LIMIT = { limit: 2, windowMs: 5 * 60_000 } as const;
