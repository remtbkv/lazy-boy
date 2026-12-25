// Feature orchestration: composes Resources (I/O) + domain (pure logic) into the
// operations the UI calls. Specs in docs/FEATURES.md.

import { Resources } from "./resources";
import { DeadlineError, SpotifyError, type Patience, type TokenSource } from "./client";
import { FORBIDDEN_PLAYLIST, ShownError } from "./messages";
import {
  dedupeByKey,
  findDuplicates,
  intersect,
  mergeUnique,
  subtract,
} from "./domain";
import type { Playlist, Track } from "./types";
import { exactTime } from "@/lib/format";

export type Progress = (collected: number, total: number) => void;

/** Save queue's one deadline, from the action's start: 30 s under Vercel's 300-s function limit,
 *  for the store write after it (recordNewPlaylist) and the answer (lane 72734, item 1). */
export const SAVE_QUEUE_DEADLINE_MS = 270_000;
/** The part of that deadline kept for the playlist write: the walk and the restore end this long
 *  before it. A write with no rate limit takes a few seconds. */
const SAVE_QUEUE_WRITE_MS = 20_000;
/** The restore (the seek back, the volume, a paused device's pause) may run this long past that
 *  deadline, so a cooldown met near the end is waited out and the device is not left muted, or
 *  playing when it was found paused: the restore comes before saving the songs (lane 72736,
 *  review 72735). A restore that ends past the deadline leaves the write no time, so the save
 *  fails and its store write never runs; the answer still arrives inside Vercel's 300 s (270 + 15 s,
 *  and a send in flight ends at it). */
const SAVE_QUEUE_RESTORE_PAST_MS = 15_000;
/** Merge, Save diff and Clean, from their start: a playlist whose fill failed is unfollowed by here, 30 s under
 *  Vercel's 300-s function limit, the cooldown of the 429 that failed the fill waited out first (lane 72755). */
export const UNFOLLOW_DEADLINE_MS = 270_000;
/** Clean's creates and adds end by here, one send's 10-s timeout before that (lane 72760). */
export const FILL_DEADLINE_MS = UNFOLLOW_DEADLINE_MS - 10_000;
/** Clean sends a rate-limited add again only up to here, room after it for the longest cooldown a patient client
 *  waits out (2 min): 12 retries of a 429 took 393 s, so the function was killed before its cleanup (lane 72755).
 *  An add that is not refused goes on past it: slow reads alone do not fail a Clean (lane 72760). */
export const FILL_RESEND_MS = UNFOLLOW_DEADLINE_MS - 130_000;
/** Merge's and Save diff's unfollow, refused with a 429 of its own, is sent again only within this long of the
 *  fill's failure: a limit that stayed took 8 unfollows and 242 s to answer (lane 72760). */
const UNFOLLOW_RESEND_MS = 60_000;
/** At most this many stray pairs are remembered (saveQueue's `strays`). */
const MAX_STRAYS = 5;

export type SaveQueueOpts = {
  /** Epoch ms the whole action must end by; default SAVE_QUEUE_DEADLINE_MS after the call. */
  deadline?: number;
  /** The re-queued songs of earlier walks that stopped before their end marker: each run left its
   *  [sentinel, song] pair on the device queue (lane 72734, item 2). */
  strays?: string[];
  /** Called once the walk is over with the pairs that may still be queued, to keep for the next run. */
  onStrays?: (strays: string[]) => Promise<void>;
};

// Save queue's playlist write (writeQueuePlaylist): sends per request, the wait before the next
// send grows by WRITE_RETRY_MS each time, and adds go one batch (Spotify's 100 cap) per request.
const WRITE_TRIES = 3;
const WRITE_RETRY_MS = 1000;
const ADD_BATCH = 100;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A failure the same request may not meet again: Spotify's 5xx, or no answer at all (a
 *  dropped connection or a timeout throws something other than a SpotifyError). A 429 is the
 *  client's to wait out, and any other 4xx would answer the same. */
function passingFailure(e: unknown): boolean {
  // Past Save queue's deadline every send is refused: sending again only spends the time left
  // before Vercel's limit (lane 72736: a restore that ran past the deadline).
  if (e instanceof DeadlineError) return false;
  return e instanceof SpotifyError ? e.status >= 500 : true;
}

export type CompareEntry = {
  playlist: Playlist;
  unsaved: Track[];
  saved: Track[];
};

export class Service {
  readonly resources: Resources;
  // Always patient, for writes that must finish whatever client the caller asked for: Save
  // queue's playlist write runs after the walk has skipped the device past every queued song,
  // and its volume restore after the walk muted the device; Remove's put-back of the copies
  // Spotify's DELETE took with the one removed (lane 71805, audit 71804 F3); the unfollow of a
  // playlist whose fill failed, which the fast client refused in the 429's own cooldown (lane 72755).
  readonly patientResources: Resources;
  // `patient` rides out rate limits for background bulk work (e.g. cleaning a
  // playlist); forwarded to Resources/HttpClient. Interactive callers omit it so
  // they fail fast and let the UI degrade rather than hang.
  constructor(token: TokenSource, patient: Patience = false, source = "untagged", owner: string | null = null, paceMs = 0) {
    this.resources = new Resources(token, patient, source, owner, paceMs);
    // A tick client's patient half is a patient one: "tick" only changes how the step's own calls meet a 429.
    this.patientResources = patient === true ? this.resources : new Resources(token, true, source, owner, paceMs);
  }

  me() {
    return this.resources.me();
  }
  myPlaylists(onlyMine = false) {
    return this.resources.myPlaylists(onlyMine);
  }
  myPlaylistsAll() {
    return this.resources.myPlaylistsAll();
  }
  playlist(id: string) {
    return this.resources.playlist(id);
  }
  playlistSnapshot(id: string, opts: { deadline?: number } = {}) {
    return this.resources.playlistSnapshot(id, opts);
  }
  playlistTracks(id: string, opts: { paceMs?: number; deadline?: number } = {}) {
    return this.resources.playlistTracks(id, undefined, opts);
  }

  /** The tracks and how many local files or episodes the copy leaves out (71740 For Rem 6). */
  playlistTracksCounted(id: string) {
    return this.resources.playlistTracksCounted(id);
  }
  recentlyPlayed(limit = 50) {
    return this.resources.recentlyPlayed(limit);
  }
  contextName(uri: string) {
    return this.resources.contextName(uri);
  }
  currentlyPlaying() {
    return this.resources.currentlyPlaying();
  }
  addToQueue(uri: string) {
    return this.resources.addToQueue(uri);
  }
  playContext(contextUri: string, offsetUri?: string) {
    return this.resources.playContext(contextUri, offsetUri);
  }
  playTracks(uris: string[]) {
    return this.resources.playTracks(uris);
  }
  nextTrack() {
    return this.resources.nextTrack();
  }
  previousTrack() {
    return this.resources.previousTrack();
  }
  resumePlayback() {
    return this.resources.resumePlayback();
  }
  pausePlayback() {
    return this.resources.pausePlayback();
  }
  saveTrack(id: string) {
    return this.resources.saveTrack(id);
  }

  removeFromPlaylist(playlistId: string, uri: string) {
    return this.resources.removeItems(playlistId, [uri]);
  }

  // Lower-level passthroughs used by the sync + clean orchestration modules
  // (src/lib/sync, src/lib/clean), which compose Spotify writes with the DB store.
  /** `until` (epoch ms), here and below: no wait or send runs past it (HttpClient.setDeadline). */
  async createPlaylist(name: string, isPublic = false, until: number | null = null) {
    return (await this.endingBy(this.resources, until, (r) => r.createPlaylist(name, isPublic))).id;
  }
  /** `resendBy` (epoch ms), here and below: no 429 is sent again past it (HttpClient.setResendBy). */
  addItems(playlistId: string, uris: string[], until: number | null = null, resendBy: number | null = null) {
    return this.endingBy(this.resources, until, (r) => r.addItems(playlistId, uris), resendBy);
  }
  /** A create-and-fill's cleanup when the fill fails (finding 71785-4); no action deletes a playlist. Always
   *  patient, so it waits out the rate limit that failed the fill and then reaches Spotify, up to `until`. */
  unfollowPlaylist(playlistId: string, until: number | null = null, resendBy: number | null = null) {
    return this.endingBy(this.patientResources, until, (r) => r.unfollowPlaylist(playlistId), resendBy);
  }
  private async endingBy<T>(
    r: Resources,
    until: number | null,
    run: (r: Resources) => Promise<T>,
    resendBy: number | null = null,
  ): Promise<T> {
    r.http.setDeadline(until);
    r.http.setResendBy(resendBy);
    try {
      return await run(r);
    } finally {
      r.http.setDeadline(null);
      r.http.setResendBy(null);
    }
  }
  addItemsAt(playlistId: string, uris: string[], position: number) {
    return this.resources.addItemsAt(playlistId, uris, position);
  }
  removeItems(playlistId: string, uris: string[]) {
    return this.resources.removeItems(playlistId, uris);
  }
  replaceItems(playlistId: string, uris: string[]) {
    return this.resources.replaceItems(playlistId, uris);
  }
  savedTracks(opts: Parameters<Resources["savedTracks"]>[1] = {}) {
    return this.resources.savedTracks(undefined, opts);
  }
  savedTracksPage(cursor: string | null) {
    return this.resources.savedTracksPage(cursor);
  }
  savedTracksHead() {
    return this.resources.savedTracksHead();
  }

  /** Create a playlist and fill it. When the fill fails, the half-filled playlist is
   *  unfollowed (best-effort) and the fill's error goes on: no playlist is left on Spotify that
   *  the store has no row for, which the next scan would list and Clean would count as
   *  library (finding 71785-4). Merge and Save diff write through this, Clean through its own
   *  (clean/run.ts). After a 429 the error is answered once the unfollow has waited the cooldown out, at most
   *  UNFOLLOW_DEADLINE_MS after `began`; a ban over 2 minutes is not waited for, and the playlist stays, as it
   *  does when the limit outlasts UNFOLLOW_RESEND_MS. */
  async createFilled(name: string, uris: string[], began = Date.now()): Promise<{ id: string; name: string }> {
    const created = await this.resources.createPlaylist(name);
    try {
      await this.resources.addItems(created.id, uris);
    } catch (e) {
      await this.unfollowPlaylist(created.id, began + UNFOLLOW_DEADLINE_MS, Date.now() + UNFOLLOW_RESEND_MS).catch(() => {});
      throw e;
    }
    return created;
  }

  /** Union of the user's entire library (liked + every owned playlist), deduped.
   *  `exceptPlaylistId` lets "clean" exclude the target itself. */
  async libraryTracks(exceptPlaylistId?: string, onProgress?: Progress): Promise<Track[]> {
    const me = await this.resources.me();
    const playlists = (await this.resources.myPlaylists()).filter(
      (p) => p.ownerId === me.id && p.id !== exceptPlaylistId,
    );
    const liked = await this.resources.savedTracks();
    // Rough total for the progress bar: liked + sum of playlist counts.
    const grandTotal = liked.length + playlists.reduce((n, p) => n + p.trackCount, 0);
    let collected = 0;
    const bump = (n: number) => {
      collected += n;
      onProgress?.(collected, grandTotal);
    };

    bump(liked.length);
    const all: Track[] = [...liked];
    for (const p of playlists) {
      const tracks = await this.resources.playlistTracks(p.id);
      all.push(...tracks);
      bump(tracks.length);
    }
    return dedupeByKey(all);
  }

  /** Merge sources (in order) into a new playlist without duplicates. */
  /** `leftOut`: the sources' local files and podcast episodes, which the copy cannot hold. */
  /** `missing`: the error for a source read's 404 (actions.ts asks the store, lib/missing-playlist.ts);
   *  without it the 404 itself is thrown. */
  async mergePlaylists(
    sourceIds: string[],
    missing?: (id: string, e: SpotifyError) => Promise<Error>,
  ): Promise<{ id: string; name: string; count: number; leftOut: number }> {
    const began = Date.now();
    const names: string[] = [];
    const lists: Track[][] = [];
    let leftOut = 0;
    for (const id of sourceIds) {
      try {
        const pl = await this.resources.playlist(id);
        names.push(pl.name);
        const read = await this.resources.playlistTracksCounted(id);
        lists.push(read.tracks);
        leftOut += read.leftOut;
      } catch (e) {
        // A source read's 403 is another account's playlist in development mode (the dock lists
        // followed ones); without this the toast was Spotify's raw body (8362-2). The writes below
        // are not wrapped, so their 403s never claim another account.
        if (e instanceof SpotifyError && e.status === 403) throw new SpotifyError(403, FORBIDDEN_PLAYLIST);
        // A 404 is a deleted source when the app knew it; the toast says so (Rem's call 3, 8472-3).
        // Spotify also answers 404 for a playlist it does not serve this app (review of lane 72721).
        if (e instanceof SpotifyError && e.status === 404 && missing) throw await missing(id, e);
        throw e;
      }
    }
    const merged = mergeUnique(lists);
    // The joined name can pass Spotify's 100 characters; record the clamped name the create sent.
    const created = await this.createFilled(names.join(" + "), merged.map((t) => t.uri), began);
    return { id: created.id, name: created.name, count: merged.length, leftOut };
  }

  /** Duplicates within a single playlist. */
  async findDuplicates(playlistId: string): Promise<Track[]> {
    const tracks = await this.resources.playlistTracks(playlistId);
    return findDuplicates(tracks);
  }

  /** Save the current playback queue to a playlist (Premium + active device).
   *
   *  Spotify's GET /me/player/queue is forbidden for many apps (403), so we use the
   *  original skip-through trick: mute (when the device allows it), queue a rare
   *  sentinel track followed by the current track, then skip forward collecting each
   *  song until the sentinel is immediately followed by the re-queued current track,
   *  and restore the position + volume (and a paused device's pause). Paced with small sleeps so fast skipping isn't
   *  rate-limited. */
  async saveQueue(
    timeZone: string | null = null,
    opts: SaveQueueOpts = {},
  ): Promise<{ id: string; name: string; count: number; partial?: true }> {
    const deadline = opts.deadline ?? Date.now() + SAVE_QUEUE_DEADLINE_MS;
    // Both clients stop waiting at the deadline (HttpClient.setDeadline): the walk
    // SAVE_QUEUE_WRITE_MS before it, the write at it, and the restore SAVE_QUEUE_RESTORE_PAST_MS
    // after it (walkAndSaveQueue). Cleared on the way out: a Service lives for one request, but its
    // clients are not Save queue's alone.
    this.resources.http.setDeadline(deadline - SAVE_QUEUE_WRITE_MS);
    this.patientResources.http.setDeadline(deadline - SAVE_QUEUE_WRITE_MS);
    try {
      return await this.walkAndSaveQueue(timeZone, deadline, opts);
    } finally {
      this.resources.http.setDeadline(null);
      this.patientResources.http.setDeadline(null);
    }
  }

  private async walkAndSaveQueue(
    timeZone: string | null,
    deadline: number,
    opts: SaveQueueOpts,
  ): Promise<{ id: string; name: string; count: number; partial?: true }> {
    const SENTINEL_ID = "6sVK7RXMHRGxAefiqEGEbP"; // "bittersweet" by $up1 — Rem's own song too (2017+, bibimbap)
    const SENTINEL_URI = `spotify:track:${SENTINEL_ID}`;
    const MAX = 100; // Spotify queues cap around 100
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    // The walk stops reading at WALK_BUDGET_MS and saves what it read, as a partial save: each
    // item takes about 1.5 to 2 s, so the 210 items the step limit allows ran past Vercel's 300-s
    // function limit and the 5-min action lock, which left the device muted and saved nothing
    // (review of lane 72721, item 1). The rest (a stall's 15 s, the restore, the write) fits in the
    // ~100 s left.
    const WALK_BUDGET_MS = 200_000;
    const began = Date.now();
    // And never later than 70 s before the action's deadline, which the restore and the write share
    // (SaveQueueOpts.deadline): the action's own reads before the walk count against it too.
    const walkEnd = Math.min(began + WALK_BUDGET_MS, deadline - 70_000);
    // The restore is never refused by the walk's deadline: from the seek back on, both clients wait
    // until SAVE_QUEUE_RESTORE_PAST_MS past the action's deadline (lane 72736, review 72735: a 429
    // with Retry-After 60 at 190 s left the device muted while the write after it succeeded).
    const restoreTime = () => {
      this.resources.http.setDeadline(deadline + SAVE_QUEUE_RESTORE_PAST_MS);
      this.patientResources.http.setDeadline(deadline + SAVE_QUEUE_RESTORE_PAST_MS);
    };

    const start = await this.resources.playbackState();
    if (!start || !start.trackUri) {
      throw new ShownError("No active device — open Spotify and play a song first.");
    }
    const position = start.progressMs;
    const currentUri = start.trackUri;
    const wasPaused = !start.isPlaying;
    if (wasPaused) await this.resources.resumePlayback();
    // Two copies of a song in a row are told from a skip the device dropped by the playback
    // position: a copy starts near 0, while the song skipped from, still playing, is past
    // DWELL_MS, which each song is held to before its skip (Rem's call 7, Dec 23, 2026; 71016-3).
    // Under repeat-one a skip can replay the same song from 0, which looks like a copy, so there
    // the walk keeps telling items apart by uri alone and a repeat is still read as a stall.
    // Tradeoff: up to ~1 s more per queued song while muted.
    const DWELL_MS = 1200;
    const byPosition = start.repeatState !== "track";

    // Mute while skipping so it isn't a blast of song intros. Best-effort: some
    // devices (phones) can't be volume-controlled (403) — just carry on unmuted.
    let restoreVolume: number | null = null;
    if (start.volumePercent != null && start.volumePercent > 0) {
      try {
        await this.resources.setVolume(0);
        restoreVolume = start.volumePercent;
      } catch {
        /* device volume not controllable */
      }
    }

    const collected: { id: string | null; uri: string }[] = [];
    // Set when the walk reached the end marker or the end of playback. A throw before that
    // leaves the rest of the queue on the device, so the answer says the save is partial
    // (finding 71785-1); a throw from the seek back after a finished walk does not.
    let walked = false;
    // The pairs earlier stopped walks left queued that this walk has not met (lane 72734, item 2).
    const strays = [...(opts.strays ?? [])];
    // Our own pair: queued, and still on the device until the walk meets it or playback ends.
    let pairQueued = false;
    let pairLeft = false;
    try {
      // Sentinel marks the end of the real queue; re-queue the current track after
      // it so playback lands back where it started.
      await this.resources.addToQueue(SENTINEL_URI);
      await this.resources.addToQueue(currentUri);
      pairQueued = pairLeft = true;
      await this.resources.nextTrack();
      await sleep(300);

      // Follow the player item's uri: currentlyPlaying() answers null for a podcast episode
      // or a local file, which ended the walk there (finding 7909-1). Such items are
      // stepped over below and not saved.
      const playingItem = async () => {
        const s = await this.resources.playbackState();
        return s?.trackUri ? { id: s.trackId, uri: s.trackUri, progressMs: s.progressMs } : null;
      };
      type Item = NonNullable<Awaited<ReturnType<typeof playingItem>>>;
      // After a skip: wait while the player still reports the song skipped from (`stalled`).
      const moved = async (stalled: (s: Item) => boolean): Promise<Item | null> => {
        // Wait for the track to actually change; nudge again if it stalls. DEADLINED:
        // with repeat-one on the device, `next` replays the same id forever and this
        // inner loop used to spin unboundedly at 1-2 Spotify calls per 150ms — a runaway
        // call generator (audit 2026-08-19, T2.12). 15s of no movement = the walk is
        // stuck; bail with what's collected (the catch below already saves partials).
        let next = await playingItem();
        let nudgedAt = Date.now();
        const stuckAt = Date.now();
        while (next && stalled(next)) {
          if (Date.now() - stuckAt > 15_000) {
            throw new Error("queue walk stalled — same track keeps playing (repeat-one on?)");
          }
          await sleep(150);
          next = await playingItem();
          if (Date.now() - nudgedAt > 1500) {
            nudgedAt = Date.now();
            await this.resources.nextTrack();
            next = await playingItem();
          }
        }
        return next;
      };
      // Before a skip: true once a fresh read shows `prev` played past DWELL_MS. The clock alone
      // said so for a song that was buffering, whose position stayed near 0, so a skip the device
      // dropped read as a copy and the song was saved twice (review of lane 72721, item 3). A song
      // that does not get there within 2 dwells is not told apart by position: a same-song read
      // after its skip is a stall, and a real copy behind it is skipped, not saved. Tradeoff: one
      // more /me/player read per song, and on a device whose position never moves each song
      // takes about 3 s, so the time budget ends the walk after about 70 songs.
      // A fresh read of another song is a late skip that already moved the device (a nudge's or a
      // dropped skip's): that song is the next item, and is not skipped unread (lane 72734, item 3).
      const heldPastDwell = async (prev: Item): Promise<boolean | Item> => {
        const giveUpAt = Date.now() + 2 * DWELL_MS;
        let s: Item | null = prev;
        while (s && s.uri === prev.uri) {
          if (s.progressMs >= DWELL_MS) return true;
          if (Date.now() >= giveUpAt) return false;
          await sleep(Math.max(DWELL_MS - s.progressMs, 150));
          s = await playingItem();
        }
        return s ?? false;
      };
      const advance = async (prev: Item): Promise<Item | null> => {
        const held = byPosition && (await heldPastDwell(prev));
        if (typeof held === "object") return held;
        const byPos = held;
        await this.resources.nextTrack();
        await sleep(300);
        return moved((s) => s.uri === prev.uri && (!byPos || s.progressMs >= DWELL_MS / 2));
      };

      // The first skip's read waits too (finding 71785-5): the song that was playing, at or
      // past where it was, is a read Spotify has not updated yet or a skip the device dropped,
      // and was saved as the first entry while the first queued song went unread. The same
      // song back near its start is a queued copy of it, and is the first entry. Tradeoff: a
      // walk started in a song's first second cannot tell the two apart, and skips that copy.
      let curr = await moved((s) => s.uri === currentUri && s.progressMs + 1000 >= position);
      // A run started on the sentinel: its first item is one after a sentinel, so the stray check
      // below runs on it too. An earlier walk that stopped while its end marker played kept its
      // pair as a stray, and the pair's song is this item (lane 72736, review 72735).
      if (curr && currentUri === SENTINEL_URI) {
        const stray = strays.indexOf(curr.uri);
        if (stray >= 0) {
          strays.splice(stray, 1);
          curr = await advance(curr);
        }
      }
      // `n` counts saved songs, the limit; `steps` every item walked, episodes and local files
      // included, so a queue with episodes is walked to its end (Rem's call 7; 70124-8), and a
      // walk that never meets the end marker still stops.
      let n = 0;
      let steps = 0;
      let outOfTime = false;
      while (curr && n <= MAX + 5 && steps <= 2 * (MAX + 5)) {
        if (Date.now() >= walkEnd) {
          outOfTime = true;
          // The song playing now was read and is no longer queued: save it, or it is lost
          // (lane 72734, item 2). Not an episode or a local file, and not the sentinel, which may
          // be the end marker.
          if (curr.uri.startsWith("spotify:track:") && curr.uri !== SENTINEL_URI) {
            collected.push({ id: curr.id, uri: curr.uri });
            n++;
          }
          break;
        }
        steps++;
        if (curr.uri === SENTINEL_URI) {
          // The sentinel is a real song Rem plays, so it can also be a genuine queue
          // entry. The end marker is the sentinel followed by the re-queued current
          // track: skip once more and look. Landing on the current track means the
          // walk is done and playback is already back on the original song.
          if (currentUri === SENTINEL_URI) {
            // The pair is [sentinel, sentinel]: indistinguishable, and waiting for an id
            // change would stall. Treat the first as the marker.
            await this.resources.nextTrack();
            await sleep(300);
            pairLeft = false;
            break;
          }
          const after = await advance(curr);
          if (!after || after.uri === currentUri) {
            pairLeft = false;
            break;
          }
          // A pair an earlier stopped walk left queued (`strays`): skip both, save neither (lane
          // 72734, item 2). Checked after our own end marker, so a stray of the song playing now
          // can end the walk early but never walks it past its end into the context. Tradeoff: a
          // stray kept after the pair was played through skips a real sentinel-then-song pair.
          const stray = strays.indexOf(after.uri);
          if (stray >= 0) {
            strays.splice(stray, 1);
            curr = await advance(after);
            continue;
          }
          collected.push({ id: curr.id, uri: curr.uri });
          n++;
          curr = after;
          continue;
        }
        if (steps === MAX - 7) await sleep(10000); // let the API's queue view catch up
        if (!curr.uri.startsWith("spotify:track:")) {
          // A podcast episode or local file: step over it without saving it (the walk's
          // playlist holds songs only, FEATURES.md). It counts toward `steps`, not the song limit.
          curr = await advance(curr);
          continue;
        }
        collected.push({ id: curr.id, uri: curr.uri });
        n++;
        curr = await advance(curr);
      }
      // Playback ended: nothing is queued any more, our pair and the strays included.
      if (!curr) pairLeft = false;
      // Out of time: the rest of the queue is still on the device and playback is on a queued
      // song, so there is no seek back, and the answer says the save is partial.
      if (!outOfTime) {
        walked = true;
        restoreTime();
        await this.resources.seek(position);
      }
    } catch (e) {
      // Spotify can refuse a player command (403 "Player command failed") on the
      // back of rapid skipping. If we already collected the queue, that's the part
      // that matters — don't lose it; fall through and still save what we have.
      if (collected.length === 0) throw e;
    } finally {
      restoreTime();
      // A walk started on a paused device leaves it paused, as it found it (Rem's call 7; 7909-3).
      // First on the fast client, before the volume comes back, so the restore is not heard. The
      // volume comes back before the patient pause: that one can wait out a cooldown of up to
      // 2 min, and the device stayed muted through it, or for good when the function ran out of
      // time (review of lane 72721, item 2). Tradeoff: when the fast pause fails, the song is
      // heard at its volume until the patient pause lands.
      let paused = !wasPaused;
      if (wasPaused) {
        try {
          await this.resources.pausePlayback();
          paused = true;
        } catch {
          /* the patient pause below */
        }
      }
      if (restoreVolume != null) {
        // Patient: after a 429 mid-walk the fast client throws while the shared cooldown is
        // over 5 s, and the device stayed muted (finding 7909-2).
        try {
          await this.patientResources.setVolume(restoreVolume);
        } catch {
          /* ignore */
        }
      }
      if (!paused) {
        try {
          await this.patientResources.pausePlayback();
        } catch {
          /* ignore */
        }
      }
      // The pairs still on the device for the next run: none once the walk met its end marker or
      // playback ended (everything before them was walked), else the unmet strays and our own.
      if (pairQueued && opts.onStrays) {
        const left = pairLeft ? [...strays, currentUri].slice(-MAX_STRAYS) : [];
        await opts.onStrays(left).catch(() => {});
      }
    }

    if (collected.length === 0) {
      throw new ShownError("Nothing to save from queue.");
    }
    // Let any player-command throttling settle before the playlist write, so the
    // save itself isn't refused on the back of all the rapid skipping.
    await sleep(800);
    // The write has until the action's deadline, whatever the restore above left of it (a restore
    // that ran past it leaves none). A rate limit that outlasts it fails the save in time, not with
    // the function killed.
    this.patientResources.http.setDeadline(deadline);
    // Stamp each save with the local date/time so every queue snapshot is a
    // distinct playlist (e.g. "Saved queue — Jun 2, 2026, 3:25 PM"), in the zone the user's
    // browser published (`timeZone`, the caller's store read); without one, the runtime's (UTC
    // on the server), which named a Tokyo friend's 12:25 PM save 3:25 AM (lane 71740 A9).
    const name = `Saved queue — ${exactTime(new Date().toISOString(), timeZone ?? undefined)}`;
    // The walk has emptied the device's queue, so this playlist is the only copy: write it on
    // the patient client, which waits out a 429 the fast one would throw on (finding 7898-1),
    // and send a create or an add again after a 5xx or a dropped connection (writeQueuePlaylist,
    // finding 71785-2). A refusal here is not a player error: rethrown as a plain Error with the
    // same message, so saveQueueAction's 403/404 player branch does not read it as one (finding 8362-1).
    try {
      const created = await this.writeQueuePlaylist(name, collected.map((t) => t.uri));
      return { id: created.id, name: created.name, count: collected.length, ...(walked ? {} : { partial: true as const }) };
    } catch (e) {
      if (e instanceof SpotifyError) throw new Error(e.message, { cause: e });
      throw e;
    }
  }

  /** Save queue's playlist write. The walk has skipped the device past every queued song, so
   *  this playlist is the only copy of them: a 5xx or a dropped connection on the create or on
   *  an add is sent again, up to WRITE_TRIES sends, where HttpClient sends a POST once
   *  (finding 71785-2). Before an add is sent again, the playlist's total says whether the
   *  failed one landed, so a batch is not doubled. Tradeoff: a create Spotify applied but
   *  answered 5xx leaves an empty playlist beside the saved one. */
  private async writeQueuePlaylist(name: string, uris: string[]): Promise<{ id: string; name: string }> {
    let created: { id: string; name: string } | undefined;
    for (let tries = 1; !created; tries++) {
      try {
        created = await this.patientResources.createPlaylist(name);
      } catch (e) {
        if (tries >= WRITE_TRIES || !passingFailure(e)) throw e;
        await sleep(WRITE_RETRY_MS * tries);
      }
    }
    const id = created.id;
    for (let off = 0; off < uris.length; off += ADD_BATCH) {
      const batch = uris.slice(off, off + ADD_BATCH);
      for (let tries = 1; ; tries++) {
        try {
          await this.patientResources.addItems(id, batch);
          break;
        } catch (e) {
          if (tries >= WRITE_TRIES || !passingFailure(e)) throw e;
          await sleep(WRITE_RETRY_MS * tries);
          const total = await this.patientResources.playlist(id).then(
            (p) => p.trackCount,
            () => null,
          );
          if (total !== null && total >= off + batch.length) break;
        }
      }
    }
    return created;
  }

  /** Song diff vs another user's public playlists. */
  async compareUser(userId: string): Promise<{ user: { id: string; displayName: string; image: string | null }; entries: CompareEntry[] }> {
    const cleanId = parseUserId(userId);
    const [user, theirPlaylists, myLibrary] = await Promise.all([
      this.resources.user(cleanId),
      this.resources.userPlaylists(cleanId),
      this.libraryTracks(),
    ]);
    const entries: CompareEntry[] = [];
    for (const pl of theirPlaylists) {
      const tracks = await this.resources.playlistTracks(pl.id);
      entries.push({
        playlist: pl,
        unsaved: subtract(tracks, myLibrary),
        saved: intersect(tracks, myLibrary),
      });
    }
    return { user, entries };
  }

  /** Create a playlist from an explicit set of URIs (used to save a compare diff). */
  async createFromUris(name: string, uris: string[]): Promise<{ id: string; name: string; count: number }> {
    const created = await this.createFilled(name, uris);
    return { id: created.id, name: created.name, count: uris.length };
  }
}

/** Accept a raw id, a `spotify:user:ID` uri, or an open.spotify.com profile URL. */
export function parseUserId(input: string): string {
  const trimmed = input.trim();
  if (trimmed.includes("open.spotify.com")) {
    return trimmed.split("?")[0].split("/").filter(Boolean).pop() ?? trimmed;
  }
  if (trimmed.startsWith("spotify:user:")) return trimmed.split(":").pop()!;
  return trimmed;
}
