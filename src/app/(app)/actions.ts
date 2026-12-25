"use server";

import { revalidatePath } from "next/cache";
import { after } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { disconnect, disconnectError, DISCONNECT_WORD, logOutFrom } from "@/lib/account";
import { auth, signIn, signOut, getValidAccessTokenFor, readSpotifyAccessToken } from "@/lib/auth";
import type { Uid } from "@/lib/identity";
import { requireTabUser, STALE_TAB, type StaleTab } from "@/lib/tab-user";
import { getSpotify } from "@/lib/session";
import { LEASE_WINDOW_MS } from "@/lib/deletion";
import { deleteAccount } from "@/lib/deletion-runtime";
import { expireUserCache } from "@/lib/user-cache";
import { gateFromSession, logOutGate } from "@/lib/session-gate";
import { SAVE_QUEUE_DEADLINE_MS, spotifyClient, spotifyCooldownMs, SpotifyError, type OwnedToken, type Track } from "@/lib/spotify";
import { intersect, keyOf, reinsertPositions, subtract } from "@/lib/spotify/domain";
import { FORBIDDEN_PLAYLIST, refusalText, ShownError, SOMETHING_WENT_WRONG } from "@/lib/spotify/messages";
import { playlist404 } from "@/lib/missing-playlist";
import { scrubErrorMessage } from "@/lib/error-scrub";
import { afterResponse } from "@/lib/after-response";
import { runTask, taskDone } from "@/lib/tasks/registry";
import { cleanPhase1, reconcileClean } from "@/lib/clean/run";
import { forUser, recordClientMetrics, type UserStore } from "@/lib/db";
import { getAppMeta } from "@/lib/app-db";
import { allowUserCall, LIBRARY_WRITE_LIMIT, PLAYER_LIMIT, SAVE_QUEUE_LIMIT } from "@/lib/user-bucket";

export type ActionResult<T = object> =
  | ({ ok: true } & T)
  | { ok: false; error: string; stale?: true };

function fail(e: unknown, source = "action"): { ok: false; error: string } {
  // getSpotify(uid, "action:…") redirects to /login on a dead token row by THROWING Next's control-flow
  // error; mapping it to a result would show the user a literal "NEXT_REDIRECT" toast
  // instead of logging them out. Rethrow Next's internals, map only real errors.
  unstable_rethrow(e);
  // A Spotify refusal, or an Error wrapping one (Save queue's playlist write): the toast gets one
  // of messages.ts's sentences, never Spotify's text or JSON, and the status and body go to the
  // server's log (Rem's call 3, Dec 23, 2026; 8472-3).
  const refusal = spotifyRefusal(e);
  if (refusal) {
    logRefusal(source, refusal);
    return { ok: false, error: refusalText(refusal.status, refusal.message) };
  }
  // The app's own sentences are shown; any other error's text ("fetch failed", an abort, Save
  // queue's stall) goes to the same log, and the user gets SOMETHING_WENT_WRONG (review of lane
  // 72721, item 6).
  if (e instanceof ShownError) return { ok: false, error: e.message };
  logServerError(source, e instanceof Error ? `${e.name}: ${e.message}` : `thrown: ${String(e)}`);
  return { ok: false, error: SOMETHING_WENT_WRONG };
}

function spotifyRefusal(e: unknown): SpotifyError | null {
  if (e instanceof SpotifyError) return e;
  return e instanceof Error && e.cause instanceof SpotifyError ? e.cause : null;
}

// One server-error row per refusal (client_metrics, which /usage lists): the action, Spotify's status
// and body, ids scrubbed as instrumentation.ts's rows are, with no user on the row. Written after the
// response, never awaited (the telemetry store is the Zenbook, static check S7). Never throws.
function logRefusal(source: string, e: SpotifyError): void {
  logServerError(source, `spotify ${e.status} ${e.message}`);
}
function logServerError(source: string, text: string): void {
  const meta = scrubErrorMessage(text).slice(0, 500);
  afterResponse(() => recordClientMetrics([{ session: "server", page: source, event: "server-error", value: null, meta }]));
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
    if (!t) throw new ShownError("Spotify session expired — log out and back in.");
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
    throw new ShownError("Couldn't read your Spotify session. Try again in a moment.", { cause: e });
  });
  if (!t) throw new ShownError("Not authenticated");
}

// ---- auth ----
export async function login() {
  await signIn("spotify", { redirectTo: "/home" });
}

// Every action below that changes something takes `pageUid` first: the uid its page was rendered for
// (lib/tab-user.ts). Log out's and Disconnect's forms post it.

// Log out (RULINGS Oct 15 1:33 PM): every browser signed out and the listening history no longer
// recorded (account.ts), awaited, so capture has stopped by the time the page after it says so.
// A session whose identity check could not run is refused with an error and stays signed in, since
// nothing could be ended and the page after it says otherwise (account.ts logOutFrom). A session
// whose Spotify grant is gone logs out like a live one (logOutGate, lane 71786 F2).
export async function logout(formData: FormData): Promise<StaleTab | void> {
  const g = logOutGate(await auth());
  // A tab opened as A must not end B's sessions and recording.
  if (g.kind === "allowed" && formData.get("uid") !== g.gate.uid) return STALE_TAB;
  await logOutFrom(g);
  await signOut({ redirectTo: "/signed-out" });
}

// Disconnect (RULINGS Oct 15 1:17 PM; PLAN.md §5.4, §12.3), from /disconnect's form: the typed
// word, never the admin; then the deletion job. Steps 1-3 run now; its last step waits out the
// 50-s lease window, so it is retried once that has passed, and by the daily chores until it
// finishes. A job that could not start (its checks could not run) or refused leaves the person
// signed in with an error (account.ts disconnectError).
export async function disconnectAction(formData: FormData): Promise<{ ok: false; error: string; stale?: true } | void> {
  const g = gateFromSession(await auth());
  if (g.kind !== "allowed") return { ok: false, error: "Sign in again first." };
  // The form posts the uid its page was rendered for: a tab opened as A, in a browser since signed
  // in as B, deletes nothing and reloads the page for B (lane 72756 F1). Not a redirect: that is a
  // soft navigation, which keeps the (app) layout and so A's uid, and every later try bounced too.
  if (formData.get("uid") !== g.gate.uid) return STALE_TAB;
  const r = await disconnect(g.gate, String(formData.get("confirm") ?? ""));
  if (!r.ok) {
    return { ok: false, error: r.reason === "admin" ? "Rem's account is never deleted." : `Type ${DISCONNECT_WORD} to confirm.` };
  }
  const error = disconnectError(r.outcome);
  if (error) return { ok: false, error };
  after(async () => {
    // The first Data Cache purge now, not at the next daily run (lane 71727 row 5, /privacy's
    // purge sentence); the daily chores repeat it while the `deleted` row is kept (purgeDeparted).
    try {
      expireUserCache(g.gate.uid);
    } catch (e) {
      console.error(`[disconnect] Data Cache purge: ${String(e).split(g.gate.uid).join("<uid>")}`);
    }
    await new Promise((res) => setTimeout(res, LEASE_WINDOW_MS + 2_000));
    await deleteAccount(g.gate.uid).catch((e) => console.error(`[disconnect] retry: ${String(e)}`));
  });
  await signOut({ redirectTo: "/disconnected" });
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
// Merge, Subtract's preview, Save diff, Save to Liked and Remove share one per-user window, as the
// player actions do (lane 71805, audit 71804 F6): one stuck tab or replayed request could otherwise
// open the app-wide rate limit, and every user's probe reads "rate-limited" for that window. Merge
// and Subtract also take at most MAX_PICKED playlists, each one or more reads. Checked after the
// gate, before the token.
const LIBRARY_BUSY = { ok: false, error: "Too many library changes in a minute. Wait a moment and try again." } as const;
const libraryAllowed = (uid: Uid) =>
  allowUserCall("library-write", uid, Date.now(), LIBRARY_WRITE_LIMIT.limit, LIBRARY_WRITE_LIMIT.windowMs);
const MAX_PICKED = 50;

export async function mergeAction(
  pageUid: string,
  sourceIds: string[],
): Promise<ActionResult<{ name: string; count: number; id: string; leftOut: number }>> {
  try {
    if (sourceIds.length < 2) throw new ShownError("Pick at least two playlists.");
    if (sourceIds.length > MAX_PICKED) throw new ShownError(`Pick at most ${MAX_PICKED} playlists.`);
    const user = await requireTabUser(pageUid);
    if ("ok" in user) return user;
    if (!libraryAllowed(user.uid)) return LIBRARY_BUSY;
    const sp = await getSpotify(user.uid, "action:merge");
    const store = forUser(user.uid);
    // Per source set: the same playlists picked in another order are the same merge.
    const key = `merge:${[...new Set(sourceIds)].sort().join(",")}`;
    return await withActionLock(store, key, "A merge of these playlists is already running.", async () => {
      const r = await sp.mergePlaylists(sourceIds, (id, e) => playlist404(store, id, e));
      await recordNewPlaylist(store, r.id, r.name, r.count);
      revalidatePath("/playlists");
      return { ok: true, ...r };
    });
  } catch (e) {
    return fail(e, "action:merge");
  }
}

/** Clean a playlist. Phase 1 runs now against the persistent library index (fast) and
 *  its result comes straight back. Phase 2 — refresh the index from Spotify and reconcile
 *  the cleaned playlist — runs in the background; `taskId` lets the UI report any fixups.
 *  `backup` omitted → the user's saved global preference. */
export async function startCleanAction(
  pageUid: string,
  playlistId: string,
  backup?: boolean,
): Promise<
  ActionResult<{
    name: string;
    kept: number;
    removed: number;
    deduped?: number;
    leftOut?: number;
    taskId?: string;
    unique?: boolean;
    scannedAt?: string;
  }>
> {
  try {
    const user = await requireTabUser(pageUid);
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
    if (!lock) throw new ShownError("A clean of this playlist is already running.");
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
        return { ok: true, name: result.name, kept: result.kept, removed: 0, unique: true, scannedAt: result.scannedAt };
      }
      // The new playlists show in the grid right away (reconcile's syncLibrary would
      // also get there, but only after the whole background pass).
      if (result.id) await recordNewPlaylist(store, result.id, result.name, result.kept);
      if (ctx.backupId) await recordNewPlaylist(store, ctx.backupId, ctx.backupName, result.removed);
      const task = runTask(
        "clean-reconcile",
        () =>
          reconcileClean(spotifyClient(user.uid, token, true, "action:clean"), store, ctx).catch((e: unknown) => {
            // The task's error reaches the browser (/api/tasks): one of messages.ts's sentences,
            // the refusal itself logged here, while taskDone holds the invocation open.
            const refusal = spotifyRefusal(e);
            if (!refusal) throw e;
            logRefusal("action:clean-reconcile", refusal);
            throw new Error(refusalText(refusal.status, refusal.message));
          }),
        user.uid,
      );
      // Keep the invocation alive for the detached reconcile (serverless may freeze it
      // once the action returns). A callback, not the promise, so the reconcile's own after()
      // writes (api_log, the ledger) join the queue it holds open and land too (lane 71726).
      after(() => taskDone(task.id));
      revalidatePath("/playlists");
      return { ok: true, name: result.name, kept: result.kept, removed: result.removed, deduped: result.deduped, leftOut: result.leftOut, taskId: task.id, scannedAt: result.scannedAt };
    } finally {
      await store.releaseLock(`clean:${playlistId}`, lock).catch(() => {});
    }
  } catch (e) {
    return fail(e, "action:clean");
  }
}

// Save Queue's walk sends a skip and at least two /me/player reads per queued song, a song every
// 1.5 to 3 s for up to 200 s (service.ts WALK_BUDGET_MS), and a long 429 there cools the player bucket for every user's
// probe (lane 71750, 71735 finding 7). So it takes a window of its own, and it refuses while
// `cooldown:player` is live, or when that cannot be read.
const SAVE_QUEUE_BUSY = { ok: false, error: "Save Queue is busy. Wait a few minutes and try again." } as const;
async function saveQueueAllowed(uid: Uid): Promise<boolean> {
  const now = Date.now();
  if (spotifyCooldownMs() > 0) return false;
  const until = await getAppMeta("cooldown:player").then((v) => Number(v) || 0, () => Infinity);
  if (now < until) return false;
  return allowUserCall("save-queue", uid, now, SAVE_QUEUE_LIMIT.limit, SAVE_QUEUE_LIMIT.windowMs);
}

export async function saveQueueAction(pageUid: string): Promise<
  ActionResult<{ name: string; count: number; partial?: true }>
> {
  // The walk, the restore and the write share one deadline from here (service.ts
  // SAVE_QUEUE_DEADLINE_MS), so the reads before the walk count against it (lane 72734, item 1),
  // the gate's included (lane 72736, review 72735).
  const deadline = Date.now() + SAVE_QUEUE_DEADLINE_MS;
  try {
    const user = await requireTabUser(pageUid);
    if ("ok" in user) return user;
    if (!(await saveQueueAllowed(user.uid))) return SAVE_QUEUE_BUSY;
    // getSpotify is the gate (a dead session redirects to /login). The walk mutes the device
    // and can outlast a token handed out with a minute left; on a fixed token its 401s left
    // the device muted and nothing saved (finding 8024-2), so it runs on the refreshing getter.
    await getSpotify(user.uid, "action:saveQueue");
    const store = forUser(user.uid);
    // Per user: an account has one device queue, and two walks would each skip part of it.
    return await withActionLock(store, "save-queue", "Save queue is already running.", async () => {
      // The playlist is named in the user's own zone (service.ts saveQueue; lane 71740 A9).
      const zone = await store.getUserTz().catch(() => null);
      // The pairs an earlier stopped walk left on the device, skipped by this one (lane 72734, item 2).
      const strays = await store.getQueueStrays().catch(() => []);
      const r = await spotifyClient(user.uid, refreshingToken(user.uid), false, "action:saveQueue").saveQueue(zone, {
        deadline,
        strays,
        onStrays: (left) => store.setQueueStrays(left),
      });
      await recordNewPlaylist(store, r.id, r.name, r.count);
      revalidatePath("/playlists");
      // partial: the walk stopped early and the rest is still queued (finding 71785-1).
      return { ok: true, name: r.name, count: r.count, ...(r.partial ? { partial: true as const } : {}) };
    });
  } catch (e) {
    unstable_rethrow(e);
    // The walk is player commands: a free account's 403 PREMIUM_REQUIRED on the first one
    // reaches here with nothing collected, and fail() would show Spotify's raw body (8313-2).
    // The playlist write after the walk rethrows as a plain Error, so it goes to fail() (8362-1).
    if (e instanceof SpotifyError && (e.status === 404 || e.status === 403)) {
      return { ok: false, error: playbackError(e) };
    }
    return fail(e, "action:saveQueue");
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
    // (8388-1). A 404 is a deleted playlist only when the app knew it (lib/missing-playlist.ts);
    // other statuses get fail()'s sentence, as Merge's source reads do (8472-3).
    if (e instanceof SpotifyError && e.status === 403) throw new SpotifyError(403, FORBIDDEN_PLAYLIST);
    if (e instanceof SpotifyError && e.status === 404) throw await playlist404(store, id, e);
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
  pageUid: string,
  baseId: string,
  others: { id: string; name: string }[],
): Promise<ActionResult<{ kept: SubtractTrack[]; overlap: SubtractTrack[] }>> {
  try {
    if (others.length === 0) throw new ShownError("Pick at least one playlist to subtract.");
    if (others.length > MAX_PICKED) throw new ShownError(`Pick at most ${MAX_PICKED} playlists to subtract.`);
    const user = await requireTabUser(pageUid);
    if ("ok" in user) return user;
    if (!libraryAllowed(user.uid)) return LIBRARY_BUSY;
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
    return fail(e, "action:subtractPreview");
  }
}

export async function saveCompareDiffAction(
  pageUid: string,
  name: string,
  uris: string[],
): Promise<ActionResult<{ count: number }>> {
  try {
    if (uris.length === 0) throw new ShownError("Nothing to save.");
    const user = await requireTabUser(pageUid);
    if ("ok" in user) return user;
    if (!libraryAllowed(user.uid)) return LIBRARY_BUSY;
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
    return fail(e, "action:saveCompareDiff");
  }
}

// ---- player (web-player simulation) ----
// Every player action of one user shares one per-user window (PLAN §6.6, security R13): a stuck
// tab cannot spend the app's shared Spotify rate window. Checked after the gate, before the token.
const PLAYER_BUSY = { ok: false, error: "Too many player commands in a minute. Wait a moment and try again." } as const;
const playerAllowed = (uid: Uid) => allowUserCall("player", uid, Date.now(), PLAYER_LIMIT.limit, PLAYER_LIMIT.windowMs);

export async function addToQueueAction(pageUid: string, uri: string): Promise<ActionResult> {
  try {
    const user = await requireTabUser(pageUid);
    if ("ok" in user) return user;
    if (!playerAllowed(user.uid)) return PLAYER_BUSY;
    const sp = await getSpotify(user.uid, "action:addToQueue");
    await sp.addToQueue(uri);
    return { ok: true };
  } catch (e) {
    unstable_rethrow(e);
    if (e instanceof SpotifyError && (e.status === 404 || e.status === 403)) {
      return { ok: false, error: playbackError(e) };
    }
    return fail(e, "action:addToQueue");
  }
}

/** Play one track now, no context (e.g. from a search row). */
export async function playTrackAction(pageUid: string, uri: string): Promise<ActionResult> {
  try {
    const user = await requireTabUser(pageUid);
    if ("ok" in user) return user;
    if (!playerAllowed(user.uid)) return PLAYER_BUSY;
    const sp = await getSpotify(user.uid, "action:playTrack");
    await sp.playTracks([uri]);
    return { ok: true };
  } catch (e) {
    unstable_rethrow(e);
    if (e instanceof SpotifyError && (e.status === 404 || e.status === 403)) {
      return { ok: false, error: playbackError(e) };
    }
    return fail(e, "action:playTrack");
  }
}

/** Start a playlist playing AT a given track — the "play it where it lives" option on
 *  the search-row menu, so what follows is the playlist, not silence. */
export async function playFromPlaylistAction(
  pageUid: string,
  playlistId: string,
  trackUri: string,
): Promise<ActionResult> {
  try {
    const user = await requireTabUser(pageUid);
    if ("ok" in user) return user;
    if (!playerAllowed(user.uid)) return PLAYER_BUSY;
    const sp = await getSpotify(user.uid, "action:playFromPlaylist");
    await sp.playContext(`spotify:playlist:${playlistId}`, trackUri);
    return { ok: true };
  } catch (e) {
    unstable_rethrow(e);
    if (e instanceof SpotifyError && (e.status === 404 || e.status === 403)) {
      return { ok: false, error: playbackError(e) };
    }
    return fail(e, "action:playFromPlaylist");
  }
}

/** Resolve a search row (identity only — the payloads carry no uri) into the full track
 *  + the playlists it lives in, for the right-click menu. Indexed lookups, ~10 rows. */
export async function trackMenuAction(
  pageUid: string,
  name: string,
  artist: string,
): Promise<
  ActionResult<{
    track: Track;
    playlists: { id: string; name: string; uri: string }[];
  }>
> {
  const user = await requireTabUser(pageUid);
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
    return fail(e, "action:trackMenu");
  }
}

export async function saveToLikedAction(pageUid: string, trackId: string): Promise<ActionResult> {
  try {
    const user = await requireTabUser(pageUid);
    if ("ok" in user) return user;
    if (!libraryAllowed(user.uid)) return LIBRARY_BUSY;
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
  pageUid: string,
  playlistId: string,
  uri: string,
  position: number,
  // How many copies of the song the user's list shows; omitted by a tab of an older build.
  seenCopies?: number,
): Promise<ActionResult> {
  try {
    const user = await requireTabUser(pageUid);
    if ("ok" in user) return user;
    if (!libraryAllowed(user.uid)) return LIBRARY_BUSY;
    const sp = await getSpotify(user.uid, "action:removeFromPlaylist");
    const store = forUser(user.uid);
    // Spotify's DELETE takes EVERY occurrence of a uri. When the playlist holds this song
    // more than once, remove all and put the other copies back where they were (burn
    // lazyboy-review 2026-10-03, P1) — but only against the list the user is looking at.
    const order = (await store.getPlaylistTrackOrder(playlistId)).map((t) => t.uri);
    const copies = order.filter((u) => u === uri).length;
    const changed = "This playlist changed on Spotify. The list is refreshed; try again.";
    // A list showing another count is out of date. The case that matters: one copy of [A,B,A]
    // already removed, the same row pressed again or pressed in a second tab: the cache holds one
    // copy, so the DELETE below would take the copy that was meant to stay (finding 71785-3).
    // Counts, not the row: a remove compacts the cache, so a single song's row can lag by one
    // until the list re-renders, and its DELETE is right anyway.
    if (seenCopies !== undefined && seenCopies !== copies) {
      revalidatePath(`/playlists/${playlistId}`);
      return { ok: false, error: changed };
    }
    let keep: number[] = [];
    if (copies > 1) {
      if (order[position] !== uri) {
        revalidatePath(`/playlists/${playlistId}`);
        return { ok: false, error: changed };
      }
      const [live, cachedSnap] = await Promise.all([
        sp.playlist(playlistId),
        store.getPlaylistSnapshot(playlistId),
      ]);
      // A stale snapshot is normal right after this app's own edit; the positions still
      // hold if the live list is the cached one. Compared before the count below: a song
      // added on Spotify also moves the count, and was blamed on local files with nothing
      // re-read, so every press answered the same until a reload (finding 71785-7).
      if (!cachedSnap || live.snapshot !== cachedSnap) {
        const tracks = await sp.playlistTracks(playlistId);
        if (tracks.length !== order.length || tracks.some((t, i) => t.uri !== order[i])) {
          await store.storePlaylistTracks(playlistId, tracks, live.snapshot);
          revalidatePath(`/playlists/${playlistId}`);
          return { ok: false, error: changed };
        }
      }
      // The cache drops local files and episodes, so its positions are not Spotify's.
      if (live.trackCount !== order.length) {
        return {
          ok: false,
          error: "This playlist has local files or episodes, so the other copy can't be put back in place. Remove it in Spotify.",
        };
      }
      keep = reinsertPositions(order, uri, position);
    }
    await sp.removeFromPlaylist(playlistId, uri);
    try {
      // Patient: the DELETE took every copy, so a rate limit here must be waited out, not
      // answered by the fast client's give-up (lane 71805, audit 71804 F3).
      for (const at of keep) await sp.patientResources.addItemsAt(playlistId, [uri], at);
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
    return fail(e, "action:removeFromPlaylist");
  }
}

// Turn a Spotify player error into an honest message. The old code labeled every 403
// "needs Premium and an active device", which misleads when you HAVE both and something
// else failed (the common one: an active-but-restricted device — a Connect speaker, TV,
// console, or another app's web player — that shows in now-playing because reads work but
// refuses remote control). Spotify carries the real cause in the response body's
// `error.reason` / `error.message` (e.g. "PREMIUM_REQUIRED", "Restriction violated"),
// which SpotifyError.message holds raw: it picks the sentence, and is never shown (Rem's call 3).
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
  return "Spotify wouldn't start playback — open the Spotify app on the device you want and try again.";
}

// Transport controls used by the now-playing card. All share the same player-error
// handling, since that's the one expected failure on a personal player.
async function playerControl(
  pageUid: string,
  source: string,
  fn: (sp: Awaited<ReturnType<typeof getSpotify>>) => Promise<void>,
): Promise<ActionResult> {
  try {
    const user = await requireTabUser(pageUid);
    if ("ok" in user) return user;
    if (!playerAllowed(user.uid)) return PLAYER_BUSY;
    const sp = await getSpotify(user.uid, source);
    await fn(sp);
    return { ok: true };
  } catch (e) {
    unstable_rethrow(e);
    if (e instanceof SpotifyError && (e.status === 404 || e.status === 403)) {
      return { ok: false, error: playbackError(e) };
    }
    return fail(e, source);
  }
}

export async function playerSetPlayingAction(pageUid: string, play: boolean): Promise<ActionResult> {
  return playerControl(pageUid, "action:playerSetPlaying", (sp) =>
    play ? sp.resumePlayback() : sp.pausePlayback(),
  );
}

// Double-click a track in a playlist → play it within that playlist's context (so the
// queue continues through the rest of the playlist, like Spotify).
export async function playPlaylistTrackAction(
  pageUid: string,
  playlistId: string,
  trackUri: string,
): Promise<ActionResult> {
  return playerControl(pageUid, "action:playPlaylistTrack", (sp) =>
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
  pageUid: string,
  playlistId: string,
): Promise<ActionResult<{ track: string; fromTop: boolean; started: { id: string; title: string; artist: string; durationMs: number } }>> {
  try {
    const uri = `spotify:playlist:${playlistId}`;
    // Auth FIRST, then the two store reads in parallel — never in one Promise.all with
    // the gate, or a dead session still pays (and exposes) the reads before the redirect
    // throws (the rule the pages document; audit 2026-08-19 wave 2, C5). The reads are
    // instant either way; only cold (never-cached) playlists fall back to a live fetch.
    const user = await requireTabUser(pageUid);
    if ("ok" in user) return user;
    if (!playerAllowed(user.uid)) return PLAYER_BUSY;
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
        // A 404 is a deleted playlist (when the app knew it, lib/missing-playlist.ts), which the
        // player branch below called "No active device" (70159-1's open half, Rem's call 3).
        if (e instanceof SpotifyError && e.status === 404) return fail(await playlist404(store, playlistId, e), "action:resumePlaylist");
        // Any other refusal of this read is not the player's either: fail()'s sentence.
        if (e instanceof SpotifyError) return fail(e, "action:resumePlaylist");
        throw e;
      }
      tracks = fetched;
      if (fetched.length > 0) void store.storePlaylistTracks(playlistId, fetched).catch(() => {});
    }
    if (tracks.length === 0) throw new ShownError("This playlist has no playable songs.");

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
    return fail(e, "action:resumePlaylist");
  }
}
