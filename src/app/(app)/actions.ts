"use server";

import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { signIn, signOut, getValidAccessTokenFor, readSpotifyAccessToken } from "@/lib/auth";
import type { Uid } from "@/lib/identity";
import { requireActionUser } from "@/lib/require-user";
import { getSpotify } from "@/lib/session";
import { spotifyClient, SpotifyError, type OwnedToken, type Track } from "@/lib/spotify";
import { intersect, keyOf, reinsertPositions, subtract } from "@/lib/spotify/domain";
import { FORBIDDEN_PLAYLIST } from "@/lib/spotify/messages";
import { runTask, taskDone } from "@/lib/tasks/registry";
import { cleanPhase1, reconcileClean } from "@/lib/clean/run";
import { syncLibrary } from "@/lib/sync/library";
import { forUser, type UserStore } from "@/lib/db";
import { anthropicKey } from "@/lib/ai/anthropic";
import { MAX_LIMIT } from "@/lib/ai/rule";
import { currentMode } from "@/lib/budget/mode";

export type ActionResult<T = object> =
  | ({ ok: true } & T)
  | { ok: false; error: string };

function fail(e: unknown): { ok: false; error: string } {
  // getSpotify(uid, "action:…") redirects to /login on a dead token row by THROWING Next's control-flow
  // error; mapping it to a result would show the user a literal "NEXT_REDIRECT" toast
  // instead of logging them out. Rethrow Next's internals, map only real errors.
  unstable_rethrow(e);
  return { ok: false, error: e instanceof Error ? e.message : String(e) };
}

// A token getter for background tasks (clean reconcile, library sync) and the Save-queue walk that can outlive
// the ~1h access token. It refreshes through the shared cross-instance lock and caches
// briefly, so a long run never dies on a mid-run 401 yet doesn't re-hit the DB per call.
// (getValidAccessTokenFor only returns a token with ≥60s headroom, so a sub-60s cache is safe.)
// Bound to one user at creation: the task never asks whose token it holds (PLAN §5.2).
function refreshingToken(uid: Uid): () => Promise<OwnedToken> {
  let cached: OwnedToken | null = null;
  let until = 0;
  return async () => {
    if (cached && Date.now() < until) return cached;
    const t = await getValidAccessTokenFor(uid);
    if (!t) throw new Error("Spotify session expired — log out and back in.");
    cached = t;
    until = Date.now() + 55_000;
    return t;
  };
}

// The token check for the actions that build their own client (Clean, Delete) instead of calling
// getSpotify. The user already passed the gate, so a failed read gets getSpotify's sentence, never
// "Not authenticated"; only a missing token row says that (70119-1, lane 8588).
async function requireSpotifyToken(uid: Uid): Promise<void> {
  const t = await readSpotifyAccessToken(uid).catch((e: unknown) => {
    throw new Error("Couldn't read your Spotify session. Try again in a moment.", { cause: e });
  });
  if (!t) throw new Error("Not authenticated");
}

// ---- auth ----
export async function login() {
  await signIn("spotify", { redirectTo: "/home" });
}
export async function logout() {
  // Only a signed-in user's own token row is cleared: anyone could post this action, and it
  // used to clear the one global row for whoever asked (AUTHZ.md F4). A refused or
  // unavailable session still gets its cookie cleared below.
  const user = await requireActionUser();
  // Defer the token wipe off the redirect path so logout returns immediately. It still runs
  // (after the response is sent) so the background cron can't keep syncing post-logout — it
  // just no longer blocks the user on a remote DB write.
  if ("uid" in user) after(() => forUser(user.uid).clearSpotifyTokens().catch(() => {}));
  await signOut({ redirectTo: "/signed-out" });
}

// ---- playlist tools ----

// The grid renders from the DB store, so a playlist created on Spotify is invisible
// until the next full library sync (up to 30 min) in normal mode (120 in economy, none in
// freeze, src/lib/budget/modes.ts) unless we insert its row now. The next sync fills in the
// mosaic image and true position. Best-effort: the playlist exists on Spotify either way, so
// store upkeep must never fail the action.
async function recordNewPlaylist(store: UserStore, id: string, name: string, trackCount: number): Promise<void> {
  try {
    const me = await store.getMeId();
    await store.upsertStoredPlaylist({ id, name, ownerId: me, image: null, trackCount });
  } catch {
    /* next sync picks it up */
  }
}

// startCleanAction's double-submit guard for the other dock actions that create a playlist: two
// clicks landing before React commits `disabled={pending}` (or a second tab or device) ran Merge
// twice into two identical playlists, and two Save-queue walks split one device's queue between
// two playlists (finding 7898-2). A held lock answers `busy` before any Spotify call; the lock is
// released on every exit, so a finished or failed run never blocks the next for the TTL.
async function withActionLock<T>(
  store: UserStore,
  name: string,
  busy: string,
  run: () => Promise<ActionResult<T>>,
): Promise<ActionResult<T>> {
  const lock = await store.acquireLock(name, 5 * 60 * 1000);
  if (!lock) return { ok: false, error: busy };
  try {
    return await run();
  } finally {
    await store.releaseLock(name, lock).catch(() => {});
  }
}

export async function mergeAction(
  sourceIds: string[],
): Promise<ActionResult<{ name: string; count: number; id: string }>> {
  try {
    if (sourceIds.length < 2) throw new Error("Pick at least two playlists.");
    const user = await requireActionUser();
    if ("ok" in user) return user;
    const sp = await getSpotify(user.uid, "action:merge");
    const store = forUser(user.uid);
    // Per source set: the same playlists picked in another order are the same merge.
    const key = `merge:${[...new Set(sourceIds)].sort().join(",")}`;
    return await withActionLock(store, key, "A merge of these playlists is already running.", async () => {
      const r = await sp.mergePlaylists(sourceIds);
      await recordNewPlaylist(store, r.id, r.name, r.count);
      revalidatePath("/playlists");
      return { ok: true, ...r };
    });
  } catch (e) {
    return fail(e);
  }
}

/** Clean a playlist. Phase 1 runs now against the persistent library index (fast) and
 *  its result comes straight back. Phase 2 — refresh the index from Spotify and reconcile
 *  the cleaned playlist — runs in the background; `taskId` lets the UI report any fixups.
 *  `backup` omitted → the user's saved global preference. */
export async function startCleanAction(
  playlistId: string,
  backup?: boolean,
): Promise<
  ActionResult<{
    name: string;
    kept: number;
    removed: number;
    deduped?: number;
    taskId?: string;
    unique?: boolean;
  }>
> {
  try {
    const user = await requireActionUser();
    if ("ok" in user) return user;
    await requireSpotifyToken(user.uid);
    const store = forUser(user.uid);
    // Background bulk work can outlive the access token → refreshing getter, not a fixed
    // string (a 1h+ clean would otherwise 401 mid-run). Patient: ride out rate limits.
    const token = refreshingToken(user.uid);
    // Server-side double-submit guard: two clicks landing before React commits the
    // disabled state used to run TWO cleans — two identically-named playlists, two
    // backups (audit 2026-08-19 wave 2, A8). The lock outlives Phase 1 comfortably and
    // expires on its own; no release needed on the error path.
    const lock = await store.acquireLock(`clean:${playlistId}`, 5 * 60 * 1000);
    if (!lock) throw new Error("A clean of this playlist is already running.");
    // RELEASED on every exit — the first cut relied on TTL expiry alone, which blocked a
    // legitimate re-clean for 5 minutes after a finished one and leaked a permanent
    // lock:clean:<id> meta row per playlist (wave-3 adversarial review, A1). The lock's
    // job is only the Phase-1 double-submit window.
    try {
      const useBackup = backup ?? (await store.getCleanBackupPref());
      const { result, ctx } = await cleanPhase1(
        spotifyClient(user.uid, token, true, "action:clean"),
        store,
        playlistId,
        useBackup,
      );
      // Nothing removed → no playlist created, nothing to reconcile.
      if (!ctx || result.unique) {
        return { ok: true, name: result.name, kept: result.kept, removed: 0, unique: true };
      }
      // The new playlists show in the grid right away (reconcile's syncLibrary would
      // also get there, but only after the whole background pass).
      if (result.id) await recordNewPlaylist(store, result.id, result.name, result.kept);
      if (ctx.backupId) await recordNewPlaylist(store, ctx.backupId, ctx.backupName, result.removed);
      const task = runTask(
        "clean-reconcile",
        () => reconcileClean(spotifyClient(user.uid, token, true, "action:clean"), store, ctx),
        user.uid,
      );
      // Keep the invocation alive for the detached reconcile (serverless may freeze it
      // once the action returns).
      after(taskDone(task.id));
      revalidatePath("/playlists");
      return { ok: true, name: result.name, kept: result.kept, removed: result.removed, deduped: result.deduped, taskId: task.id };
    } finally {
      await store.releaseLock(`clean:${playlistId}`, lock).catch(() => {});
    }
  } catch (e) {
    return fail(e);
  }
}

/** Start playing a playlist on the active device, like double-clicking it in Spotify.
 *  Shuffle is left at whatever the device is already set to. */
export async function playPlaylistAction(playlistId: string): Promise<ActionResult> {
  return playerControl("action:playPlaylist", (sp) =>
    sp.playContext(`spotify:playlist:${playlistId}`),
  );
}

/** Delete (unfollow) one of the user's playlists, then drop it from the local store.
 *  If Spotify says it's already gone (404 — the local index was stale), treat that as a
 *  clean, silent removal AND kick off a background resync, since other things may have
 *  changed too. The resync is non-blocking — it never holds up this action. */
export async function deletePlaylistAction(
  playlistId: string,
): Promise<ActionResult<{ alreadyGone?: boolean }>> {
  try {
    const user = await requireActionUser();
    if ("ok" in user) return user;
    await requireSpotifyToken(user.uid);
    const store = forUser(user.uid);
    // Getter, not a fixed string: the delete is quick, but the fire-and-forget resync
    // below can outlive the token.
    const token = refreshingToken(user.uid);
    let alreadyGone = false;
    try {
      await spotifyClient(user.uid, token, false, "action:deletePlaylist").deletePlaylist(playlistId);
    } catch (e) {
      if (e instanceof SpotifyError && e.status === 404) alreadyGone = true;
      else throw e;
    }
    await store.deletePlaylistFromDb(playlistId);
    revalidatePath("/playlists");
    if (alreadyGone) {
      // Background resync; after() keeps the invocation alive until it finishes.
      const t = runTask(
        "sync-backend",
        (onProgress) => syncLibrary(spotifyClient(user.uid, token, true, "action:library-scan"), store, onProgress),
        user.uid,
      );
      after(taskDone(t.id));
    }
    return { ok: true, alreadyGone };
  } catch (e) {
    return fail(e);
  }
}

export async function saveQueueAction(): Promise<
  ActionResult<{ name: string; count: number }>
> {
  try {
    const user = await requireActionUser();
    if ("ok" in user) return user;
    // getSpotify is the gate (a dead session redirects to /login). The walk mutes the device
    // and can outlast a token handed out with a minute left; on a fixed token its 401s left
    // the device muted and nothing saved (finding 8024-2), so it runs on the refreshing getter.
    await getSpotify(user.uid, "action:saveQueue");
    const store = forUser(user.uid);
    // Per user: an account has one device queue, and two walks would each skip part of it.
    return await withActionLock(store, "save-queue", "Save queue is already running.", async () => {
      const r = await spotifyClient(user.uid, refreshingToken(user.uid), false, "action:saveQueue").saveQueue();
      await recordNewPlaylist(store, r.id, r.name, r.count);
      revalidatePath("/playlists");
      return { ok: true, name: r.name, count: r.count };
    });
  } catch (e) {
    unstable_rethrow(e);
    // The walk is player commands: a free account's 403 PREMIUM_REQUIRED on the first one
    // reaches here with nothing collected, and fail() would show Spotify's raw body (8313-2).
    // The playlist write after the walk rethrows as a plain Error, so it goes to fail() (8362-1).
    if (e instanceof SpotifyError && (e.status === 404 || e.status === 403)) {
      return { ok: false, error: playbackError(e) };
    }
    return fail(e);
  }
}

// ---- subtract (set difference) ----

export type SubtractTrack = {
  id: string;
  uri: string;
  title: string;
  artist: string;
  albumImage: string | null;
  durationMs: number | null; // not displayed — feeds the optimistic now-playing chip
  /** For overlap tracks: the first subtracted playlist that contains it. */
  in?: string;
};

// Tracks for a playlist — the cached index first (instant), live fetch + cache only
// when the playlist has never been synced. Same pattern as resumePlaylistAction.
async function playlistTracksCached(
  sp: Awaited<ReturnType<typeof getSpotify>>,
  store: UserStore,
  id: string,
): Promise<Track[]> {
  const cached = await store.getPlaylistTracks(id);
  if (cached.length) return cached;
  let live: Track[];
  try {
    live = await sp.playlistTracks(id);
  } catch (e) {
    // The sync caches owned playlists only, so a followed pick is read here, and in development
    // mode its 403 is another account's playlist; without this the toast was Spotify's raw body
    // (8388-1). Other statuses keep their message, as Merge's source reads do.
    if (e instanceof SpotifyError && e.status === 403) throw new SpotifyError(403, FORBIDDEN_PLAYLIST);
    throw e;
  }
  if (live.length) void store.storePlaylistTracks(id, live).catch(() => {});
  return live;
}

/** Set difference for the Subtract panel: split the base playlist's tracks into those
 *  unique to it (kept) and those that also appear in any of the subtracted playlists
 *  (overlap, tagged with which playlist claims it). Reads the synced index, so it's
 *  instant — and as fresh as the last library sync, like Clean's phase 1. */
export async function subtractPreviewAction(
  baseId: string,
  others: { id: string; name: string }[],
): Promise<ActionResult<{ kept: SubtractTrack[]; overlap: SubtractTrack[] }>> {
  try {
    if (others.length === 0) throw new Error("Pick at least one playlist to subtract.");
    const user = await requireActionUser();
    if ("ok" in user) return user;
    const sp = await getSpotify(user.uid, "action:subtractPreview");
    const store = forUser(user.uid);
    const [baseTracks, ...otherLists] = await Promise.all([
      playlistTracksCached(sp, store, baseId),
      ...others.map((o) => playlistTracksCached(sp, store, o.id)),
    ]);
    // Which subtracted playlist "claims" each song — the first one containing it.
    const sourceByKey = new Map<string, string>();
    otherLists.forEach((list, i) => {
      for (const t of list) {
        const k = keyOf(t);
        if (!sourceByKey.has(k)) sourceByKey.set(k, others[i].name);
      }
    });
    const allOthers = otherLists.flat();
    const lite = (t: Track): SubtractTrack => ({
      id: t.id,
      uri: t.uri,
      title: t.title,
      artist: t.artist,
      albumImage: t.albumImage ?? null,
      durationMs: t.durationMs ?? null,
    });
    return {
      ok: true,
      kept: subtract(baseTracks, allOthers).map(lite),
      overlap: intersect(baseTracks, allOthers).map((t) => ({
        ...lite(t),
        in: sourceByKey.get(keyOf(t)),
      })),
    };
  } catch (e) {
    return fail(e);
  }
}

export async function saveCompareDiffAction(
  name: string,
  uris: string[],
): Promise<ActionResult<{ count: number }>> {
  try {
    if (uris.length === 0) throw new Error("Nothing to save.");
    const user = await requireActionUser();
    if ("ok" in user) return user;
    const sp = await getSpotify(user.uid, "action:saveCompareDiff");
    const store = forUser(user.uid);
    // Per source pair: the action gets no playlist ids, only the name the dock builds from the
    // pair ("A minus B + C"), so that name keys the lock.
    return await withActionLock(store, `compare-diff:${name}`, "A save of this comparison is already running.", async () => {
      const r = await sp.createFromUris(name, uris);
      await recordNewPlaylist(store, r.id, r.name, r.count);
      revalidatePath("/playlists");
      return { ok: true, count: r.count };
    });
  } catch (e) {
    return fail(e);
  }
}

const TRACK_URI = /^spotify:track:[A-Za-z0-9]+$/;

/** "Describe a playlist"'s Create (lane 70290, FEATURES.md): the first and only Spotify call the
 *  feature makes, when the user presses Create on a preview. The uris are the preview's
 *  (/api/playlists/describe); like saveCompareDiffAction this only ever writes to the gated
 *  user's own account, so it checks their shape and count and goes through the same
 *  createFromUris path (createPlaylist + batched addItems). Off without the key or in freeze, like the
 *  preview (a preview fetched before freeze began creates nothing during it; 70291-10). */
export async function createDescribedPlaylistAction(
  name: string,
  uris: string[],
): Promise<ActionResult<{ count: number; name: string; id: string }>> {
  try {
    const user = await requireActionUser();
    if ("ok" in user) return user;
    if (!anthropicKey()) throw new Error("Describe a playlist is off: no Anthropic API key is set.");
    if ((await currentMode()) === "freeze") {
      throw new Error("Describe a playlist is paused while the app keeps under its monthly budget.");
    }
    const title = typeof name === "string" ? name.trim().slice(0, 100) : "";
    if (!title) throw new Error("Give the playlist a name.");
    const list = [...new Set(Array.isArray(uris) ? uris : [])];
    if (list.length === 0) throw new Error("Nothing to add.");
    if (list.length > MAX_LIMIT) throw new Error(`A described playlist holds at most ${MAX_LIMIT} songs.`);
    if (!list.every((u) => typeof u === "string" && TRACK_URI.test(u))) {
      throw new Error("That list has something in it that isn't a song.");
    }
    const sp = await getSpotify(user.uid, "action:describeCreate");
    const store = forUser(user.uid);
    return await withActionLock(store, `describe:${title}`, "This playlist is already being created.", async () => {
      const r = await sp.createFromUris(title, list);
      await recordNewPlaylist(store, r.id, r.name, r.count);
      revalidatePath("/playlists");
      return { ok: true, count: r.count, name: r.name, id: r.id };
    });
  } catch (e) {
    return fail(e);
  }
}

// ---- player (web-player simulation) ----
export async function addToQueueAction(uri: string): Promise<ActionResult> {
  try {
    const user = await requireActionUser();
    if ("ok" in user) return user;
    const sp = await getSpotify(user.uid, "action:addToQueue");
    await sp.addToQueue(uri);
    return { ok: true };
  } catch (e) {
    unstable_rethrow(e);
    if (e instanceof SpotifyError && (e.status === 404 || e.status === 403)) {
      return { ok: false, error: playbackError(e) };
    }
    return fail(e);
  }
}

/** Play one track now, no context (e.g. from a search row). */
export async function playTrackAction(uri: string): Promise<ActionResult> {
  try {
    const user = await requireActionUser();
    if ("ok" in user) return user;
    const sp = await getSpotify(user.uid, "action:playTrack");
    await sp.playTracks([uri]);
    return { ok: true };
  } catch (e) {
    unstable_rethrow(e);
    if (e instanceof SpotifyError && (e.status === 404 || e.status === 403)) {
      return { ok: false, error: playbackError(e) };
    }
    return fail(e);
  }
}

/** Start a playlist playing AT a given track — the "play it where it lives" option on
 *  the search-row menu, so what follows is the playlist, not silence. */
export async function playFromPlaylistAction(
  playlistId: string,
  trackUri: string,
): Promise<ActionResult> {
  try {
    const user = await requireActionUser();
    if ("ok" in user) return user;
    const sp = await getSpotify(user.uid, "action:playFromPlaylist");
    await sp.playContext(`spotify:playlist:${playlistId}`, trackUri);
    return { ok: true };
  } catch (e) {
    unstable_rethrow(e);
    if (e instanceof SpotifyError && (e.status === 404 || e.status === 403)) {
      return { ok: false, error: playbackError(e) };
    }
    return fail(e);
  }
}

/** Resolve a search row (identity only — the payloads carry no uri) into the full track
 *  + the playlists it lives in, for the right-click menu. Indexed lookups, ~10 rows. */
export async function trackMenuAction(
  name: string,
  artist: string,
): Promise<
  ActionResult<{
    track: Track;
    playlists: { id: string; name: string }[];
  }>
> {
  const user = await requireActionUser();
  if ("ok" in user) return user;
  try {
    const { track, playlists } = await forUser(user.uid).findTrackWithPlaylists(name, artist);
    if (!track) return { ok: false, error: "This song isn't in the library yet." };
    return {
      ok: true,
      track: {
        id: track.id,
        title: track.title,
        artist: track.artist,
        uri: track.uri,
        album: track.album ?? undefined,
        albumImage: track.albumImage,
        durationMs: track.durationMs ?? undefined,
      },
      playlists,
    };
  } catch (e) {
    unstable_rethrow(e);
    return fail(e);
  }
}

export async function saveToLikedAction(trackId: string): Promise<ActionResult> {
  try {
    const user = await requireActionUser();
    if ("ok" in user) return user;
    const sp = await getSpotify(user.uid, "action:saveToLiked");
    await sp.saveTrack(trackId);
    return { ok: true };
  } catch (e) {
    unstable_rethrow(e);
    // A 403 here means the session lacks the `user-library-modify` grant (e.g. it was
    // authorized before that scope was added) — surface a clean, actionable message
    // instead of Spotify's raw error JSON.
    if (e instanceof SpotifyError && e.status === 403) {
      return { ok: false, error: "Couldn't save — log out and back in to allow library changes." };
    }
    return { ok: false, error: "Couldn't save to Liked Songs." };
  }
}

export async function removeFromPlaylistAction(
  playlistId: string,
  uri: string,
  position: number,
): Promise<ActionResult> {
  try {
    const user = await requireActionUser();
    if ("ok" in user) return user;
    const sp = await getSpotify(user.uid, "action:removeFromPlaylist");
    const store = forUser(user.uid);
    // Spotify's DELETE takes EVERY occurrence of a uri. When the playlist holds this song
    // more than once, remove all and put the other copies back where they were (burn
    // lazyboy-review 2026-10-03, P1) — but only against the list the user is looking at.
    const order = (await store.getPlaylistTrackOrder(playlistId)).map((t) => t.uri);
    const copies = order.filter((u) => u === uri).length;
    let keep: number[] = [];
    if (copies > 1) {
      const changed = "This playlist changed on Spotify. The list is refreshed; try again.";
      if (order[position] !== uri) {
        revalidatePath(`/playlists/${playlistId}`);
        return { ok: false, error: changed };
      }
      const [live, cachedSnap] = await Promise.all([
        sp.playlist(playlistId),
        store.getPlaylistSnapshot(playlistId),
      ]);
      // The cache drops local files and episodes, so its positions are not Spotify's.
      if (live.trackCount !== order.length) {
        return {
          ok: false,
          error: "This playlist has local files or episodes, so the other copy can't be put back in place. Remove it in Spotify.",
        };
      }
      // A stale snapshot is normal right after this app's own edit; the positions still
      // hold if the live list is the cached one.
      if (!cachedSnap || live.snapshot !== cachedSnap) {
        const tracks = await sp.playlistTracks(playlistId);
        if (tracks.length !== order.length || tracks.some((t, i) => t.uri !== order[i])) {
          await store.storePlaylistTracks(playlistId, tracks, live.snapshot);
          revalidatePath(`/playlists/${playlistId}`);
          return { ok: false, error: changed };
        }
      }
      keep = reinsertPositions(order, uri, position);
    }
    await sp.removeFromPlaylist(playlistId, uri);
    try {
      for (const at of keep) await sp.addItemsAt(playlistId, [uri], at);
    } catch {
      await store.removeCachedPlaylistTrack(playlistId, uri).catch(() => {});
      revalidatePath(`/playlists/${playlistId}`);
      return {
        ok: false,
        error: "Spotify removed every copy and putting the other one back failed. Re-add it in Spotify.",
      };
    }
    // Keep the cache in step. Spotify has already removed it, so a failed cache write must
    // not report the removal as failed; the next library sync heals the row.
    await store.removeCachedPlaylistTrack(playlistId, uri, keep.length ? position : undefined).catch(
      () => {},
    );
    revalidatePath(`/playlists/${playlistId}`);
    return { ok: true };
  } catch (e) {
    return fail(e);
  }
}

// Turn a Spotify player error into an honest message. The old code labeled every 403
// "needs Premium and an active device", which misleads when you HAVE both and something
// else failed (the common one: an active-but-restricted device — a Connect speaker, TV,
// console, or another app's web player — that shows in now-playing because reads work but
// refuses remote control). Spotify carries the real cause in the response body's
// `error.reason` / `error.message` (e.g. "PREMIUM_REQUIRED", "Restriction violated"),
// which SpotifyError.message holds raw — so surface it instead of guessing.
function playbackError(e: SpotifyError): string {
  let reason = "";
  try {
    const body = JSON.parse(e.message)?.error;
    reason = body?.reason || body?.message || "";
  } catch {
    /* non-JSON body — leave reason empty */
  }
  if (/premium/i.test(reason)) return "Spotify Premium is required for playback.";
  if (e.status === 404 || /no_active_device|not found/i.test(reason)) {
    return "No active device — open Spotify and start playing on the device you want to control.";
  }
  // A bare 403 "Forbidden" (no player-specific reason) on a control command, while reads
  // work, is the Premium-only signature: Spotify's playback-control endpoints require
  // Premium, and a free account gets exactly this. (The rarer cause is a stale token
  // missing the modify-playback grant, which a re-login refreshes — hence the fallback.)
  if (e.status === 403 && (reason === "" || /^forbidden$/i.test(reason))) {
    return "Playback control needs Spotify Premium. If this account is Premium, log out and back in to refresh access.";
  }
  // Other 403s: device is reachable but won't accept the command (usually restricted).
  return reason
    ? `Spotify wouldn't start playback (${reason}). Try playing from the Spotify app on your phone or desktop.`
    : "Spotify wouldn't start playback — open the Spotify app on the device you want and try again.";
}

// Transport controls used by the now-playing card. All share the same player-error
// handling, since that's the one expected failure on a personal player.
async function playerControl(
  source: string,
  fn: (sp: Awaited<ReturnType<typeof getSpotify>>) => Promise<void>,
): Promise<ActionResult> {
  try {
    const user = await requireActionUser();
    if ("ok" in user) return user;
    const sp = await getSpotify(user.uid, source);
    await fn(sp);
    return { ok: true };
  } catch (e) {
    unstable_rethrow(e);
    if (e instanceof SpotifyError && (e.status === 404 || e.status === 403)) {
      return { ok: false, error: playbackError(e) };
    }
    return fail(e);
  }
}

export async function playerSetPlayingAction(play: boolean): Promise<ActionResult> {
  return playerControl("action:playerSetPlaying", (sp) =>
    play ? sp.resumePlayback() : sp.pausePlayback(),
  );
}

// Double-click a track in a playlist → play it within that playlist's context (so the
// queue continues through the rest of the playlist, like Spotify).
export async function playPlaylistTrackAction(
  playlistId: string,
  trackUri: string,
): Promise<ActionResult> {
  return playerControl("action:playPlaylistTrack", (sp) =>
    sp.playContext(`spotify:playlist:${playlistId}`, trackUri),
  );
}

// "Pick up where you left off": start the chosen playlist on the active device at the
// song *after* where you left off. Assumes in-order (non-shuffled) listening.
//
// The leave-off point is scoped to your MOST RECENT listening session, then within that
// session it's the end of the run (gaps of up to 10 positions) holding the newest play, or, when that run is one stray tap, the longest run's
// end, unless every run is a single song (the newest wins). Two protections, two scales:
//   - Recency (session scope): if you got deep into the playlist days ago, then today
//     restarted and only played a few songs, today's short session wins — we don't shove
//     you back to the old deep spot. (This was the bug: the all-time longest run let an
//     older, deeper session push the resume point far past where you actually stopped.)
//   - In-session robustness (newest run, longest as fallback): a deliberate jump of two or more songs wins,
//     while a one-off accidental tap deep in the list is its own length-1 run and won't win, so we never
//     skip you past songs you haven't heard, unless every run in the session is a single song (the newest wins).
// No history for that playlist → start from the top. Needs an active device + Premium.
export async function resumePlaylistAction(
  playlistId: string,
): Promise<ActionResult<{ track: string; fromTop: boolean; started: { id: string; title: string; artist: string; durationMs: number } }>> {
  try {
    const uri = `spotify:playlist:${playlistId}`;
    // Auth FIRST, then the two store reads in parallel — never in one Promise.all with
    // the gate, or a dead session still pays (and exposes) the reads before the redirect
    // throws (the rule the pages document; audit 2026-08-19 wave 2, C5). The reads are
    // instant either way; only cold (never-cached) playlists fall back to a live fetch.
    const user = await requireActionUser();
    if ("ok" in user) return user;
    const sp = await getSpotify(user.uid, "action:resumePlaylist");
    const store = forUser(user.uid);
    const [cached, plays] = await Promise.all([
      store.getPlaylistTrackOrder(playlistId),
      store.playedTracksInContext(uri),
    ]);
    let tracks = cached;
    if (tracks.length === 0) {
      let fetched: Track[];
      try {
        fetched = await sp.playlistTracks(playlistId);
      } catch (e) {
        // The sync caches owned playlists only, so a followed playlist is read here, and in
        // development mode its 403 is another account's playlist, as in playlistTracksCached.
        // Answered here so the catch below keeps playbackError for the player's own errors;
        // without this the toast said Premium (finding 70159-1).
        if (e instanceof SpotifyError && e.status === 403) return { ok: false, error: FORBIDDEN_PLAYLIST };
        throw e;
      }
      tracks = fetched;
      if (fetched.length > 0) void store.storePlaylistTracks(playlistId, fetched).catch(() => {});
    }
    if (tracks.length === 0) throw new Error("This playlist has no playable tracks.");

    // Each track id → its position in the playlist (first occurrence wins for the rare
    // duplicate). Also index by name+artist as a fallback: Spotify gives the same song
    // different ids in a playlist vs. in recently-played (track relinking / duplicate
    // releases), so an id-only match silently drops those plays — which sent Resume back to
    // an earlier song than where you actually stopped. Plays are oldest→newest; map each to
    // {position, time}, dropping any whose song isn't in the playlist at all.
    const posOf = new Map<string, number>();
    const posByKey = new Map<string, number>();
    const songKey = (name: string | null | undefined, artist: string | null | undefined) =>
      `${(name ?? "").toLowerCase().trim()} ${(artist ?? "").toLowerCase().trim()}`;
    for (let i = 0; i < tracks.length; i++) {
      if (!posOf.has(tracks[i].id)) posOf.set(tracks[i].id, i);
      const key = songKey(tracks[i].title, tracks[i].artist);
      if (!posByKey.has(key)) posByKey.set(key, i);
    }
    const events: { pos: number; t: number }[] = [];
    for (const p of plays) {
      const pos = posOf.get(p.trackId) ?? posByKey.get(songKey(p.name, p.artist));
      const t = Date.parse(p.playedAt);
      if (pos !== undefined && !Number.isNaN(t)) events.push({ pos, t });
    }

    // Scope to the most recent session: split the time-ordered plays wherever the gap
    // between consecutive plays exceeds SESSION_GAP, and keep only the last group.
    const SESSION_GAP_MS = 3 * 60 * 60 * 1000;
    let sessionStart = 0;
    for (let i = 1; i < events.length; i++) {
      if (events[i].t - events[i - 1].t > SESSION_GAP_MS) sessionStart = i;
    }
    const positions = Array.from(new Set(events.slice(sessionStart).map((e) => e.pos))).sort(
      (a, b) => a - b,
    );

    // Within the session, runs are position-clusters tolerating small skips (a gap of up
    // to GAP positions between consecutive plays counts as the same run). The run that
    // wins is the one CONTAINING THE MOST RECENT PLAY — "where you actually stopped" —
    // not the longest: play 0-9, jump to 50-55, stop → you stopped at 55, and longest-run
    // resumed you at 10 (audit 2026-08-19 wave 2, C1). Longest is the fallback when the
    // newest play's position isn't in any run (can't happen, but belt and braces).
    const GAP = 10;
    const session = events.slice(sessionStart);
    const lastPos = session.length ? session[session.length - 1].pos : -1;
    let bestEnd = -1;
    let bestLen = 0;
    let lastPosRunEnd = -1;
    let lastPosRunLen = 0;
    let runStart = 0;
    for (let k = 1; k <= positions.length; k++) {
      const broke = k === positions.length || positions[k] - positions[k - 1] > GAP;
      if (broke) {
        const len = k - runStart;
        const runLo = positions[runStart];
        const runHi = positions[k - 1];
        if (lastPos >= runLo && lastPos <= runHi) {
          lastPosRunEnd = runHi;
          lastPosRunLen = len;
        }
        if (len > bestLen) {
          bestLen = len;
          bestEnd = runHi;
        }
        runStart = k;
      }
    }
    // The newest play's run wins — that's where you stopped — UNLESS it's a length-1 run:
    // an unconditional override let a single stray tap as the session's last event skip
    // you past everything you'd actually heard (wave-3 adversarial review, A4 — the exact
    // case the length-tolerance exists for). A deliberate jump covers ≥2 songs and wins;
    // a lone tap falls back to the longest run, unless every run is a single song (the newest wins).
    if (lastPosRunEnd >= 0 && (lastPosRunLen >= 2 || bestLen <= 1)) bestEnd = lastPosRunEnd;
    // If your run already reached the last track, you've finished the playlist — start
    // over from the top rather than replaying the final song.
    const finished = bestEnd >= 0 && bestEnd + 1 >= tracks.length;
    const fromTop = bestEnd < 0 || finished;
    const startIdx = fromTop ? 0 : bestEnd + 1;
    const start = tracks[startIdx];
    await sp.playContext(uri, start.uri);
    // The song it started, so the bar shows it when the action returns instead of at the next
    // poll (NOW_PLAYING_2S.md L1).
    return {
      ok: true,
      track: start.title,
      fromTop,
      started: { id: start.id, title: start.title, artist: start.artist, durationMs: start.durationMs ?? 0 },
    };
  } catch (e) {
    unstable_rethrow(e);
    if (e instanceof SpotifyError && (e.status === 404 || e.status === 403)) {
      return { ok: false, error: playbackError(e) };
    }
    return fail(e);
  }
}
