// THE cross-user path (docs/FRIENDS.md §4). The only module that opens a database or reads a token
// of a uid other than the request's gated uid. Every function takes the gated uid `me` and the
// friend's uid as the client sent it, asks linkedFriend in the same request before any read of the
// friend, and returns only the computed answer, in fixed sentences on failure (a libSQL message can
// name the friend's database host). Static checks: tests/isolation/static.test.ts.
import "server-only";
import { createHmac, hkdfSync, randomUUID } from "node:crypto";
import {
  claimFriendSong,
  enqueueFriendSong,
  friendReadRefusal,
  linkedFriend,
  markFriendStale,
  stampFriendRead,
  takeFriendRead,
  type EnqueueRefusal,
} from "@/lib/app-db";
import { freshStoredAccessToken } from "@/lib/auth";
import { forUser, forUserAt, type UserStore } from "@/lib/db";
import { sendClaimed } from "@/lib/friends/deliver";
import type { Uid } from "@/lib/identity";
import { BACKUP_PREFIX } from "@/lib/clean/names";
import { spotifyClient, type Track } from "@/lib/spotify";
import { diffTracks } from "@/lib/spotify/domain";

/** Songs per list in an answer; the counts beside them are the true sizes. */
export const LIST_CAP = 2000;

export const NOT_LINKED = "You're not linked with this person.";
export const READ_FAILED = "Couldn't read your friend's playlists. Try again in a moment.";
/** How old a friend's last complete library scan may be before nothing of theirs is served
 *  (library_synced_at, which library.ts stamps only when a scan reaches the end; a scan cut short or
 *  stopped by an error has stored the playlist list but leaves it; since lane 72716 also
 *  library_listed_at, the list-read time of the last scan that ended without an error, cut short
 *  included, read together by getFriendScanAt; a scan that threw stamps neither): a playlist they made private
 *  shows until a scan stores the new flag, and the tick skips the rescan for a dormant
 *  user (no sign-in for 30 days) and in freeze. The scheduled rescan comes every 30 minutes for an
 *  active user and every 150 for an idle one (tick.ts RESCAN_ACTIVE_MS, RESCAN_IDLE_MS; economy's
 *  floor is 120, budget/modes.ts), so 6 hours is more than twice the longest interval: one missed or
 *  failed rescan does not cut a friend off, and a playlist made private is shown at most 6 hours. */
export const FRIEND_SCAN_MAX_AGE_MS = 6 * 3_600_000;
// Neutral on purpose: it says nothing about when the friend last used Lazy Boy or Spotify.
const notAvailable = (name: string) => `${name}'s playlists aren't available right now.`;
const scanFresh = async (store: UserStore) => {
  const v = await store.getFriendScanAt();
  const at = v === null ? NaN : Date.parse(v);
  return Number.isFinite(at) && Date.now() - at <= FRIEND_SCAN_MAX_AGE_MS;
};
/** The linked friend's store once its last complete scan is recent, or the refusal. It runs before
 *  takeFriendRead, so a refusal spends none of the friend's daily reads. Before it opens their store,
 *  one read of the app database (friendReadRefusal) refuses a friend whose 40 reads today are spent,
 *  or whose scan a read found too old in the last 5 minutes, without opening it; a stale verdict is
 *  recorded (markFriendStale), so the stale refusals that open the store are at most about one per
 *  friend every 5 minutes, from all their friends together (lane 72716). */
const freshFriendStore = async (f: { uid: Uid; dbName: string; name: string }): Promise<UserStore | string> => {
  let held: "spent" | "stale" | null;
  try {
    held = await friendReadRefusal(f.uid, Date.now());
  } catch {
    return READ_FAILED;
  }
  if (held === "spent") return READS_SPENT;
  if (held === "stale") return notAvailable(f.name);
  let fresh: boolean;
  let store: UserStore;
  try {
    store = forUserAt(f.uid, f.dbName);
    fresh = await scanFresh(store);
  } catch {
    return READ_FAILED;
  }
  if (fresh) return store;
  await markFriendStale(f.uid, Date.now()).catch(() => {});
  return notAvailable(f.name);
};

export const READS_SPENT = "Too many comparisons with this friend today. Try again tomorrow.";

export type FriendSong = { id: string; uri: string; title: string; artist: string; album: string | null; albumImage: string | null };
export type FriendList = { songs: FriendSong[]; count: number };
export type FriendDiff = { name: string; onlyMine: FriendList; onlyTheirs: FriendList; shared: FriendList };
export type Answer<T> = ({ ok: true } & T) | { ok: false; error: string };

const song = (t: Track): FriendSong => ({
  id: t.id,
  uri: t.uri,
  title: t.title,
  artist: t.artist,
  album: t.album ?? null,
  albumImage: t.albumImage ?? null,
});
const list = (ts: Track[]): FriendList => ({ songs: ts.slice(0, LIST_CAP).map(song), count: ts.length });

/** A store's owned playlists (their id is the playlist owner), never the ones they follow. With
 *  `publicOnly`, only those Spotify marks public (`isPublic === true`; unknown counts as not
 *  public) and not collaborative (only an explicit false): everything a friend sees of another
 *  person comes from these (FRIENDS.md §4). The app's own Clean backups are left out, as the
 *  library union (db.ts getLibraryTracks) leaves them out.
 *  Lane 72730: with `publicOnly`, also only a playlist whose stored tracks were read at the
 *  snapshot_id the last stored list reported it public at (db.ts getPublicSnapshots against
 *  `plsnap:<id>`). The list carries the flag and the tracks read can be older: a playlist edited
 *  while private, then made public, holds its private-era songs until a scan re-reads them (a cut
 *  scan, or one not yet run). Such a playlist is left out of every answer, with no error, until then. */
async function ownedPlaylists(store: UserStore, publicOnly: boolean): Promise<{ id: string; name: string; trackCount: number }[]> {
  const [meId, all, listed, read] = await Promise.all([
    store.getMeId(),
    store.getStoredPlaylists(),
    publicOnly ? store.getPublicSnapshots() : null,
    publicOnly ? store.getPlaylistSnapshots() : null,
  ]);
  if (!meId) return [];
  const current = (id: string) => {
    const at = listed?.get(id);
    return !!at && read?.get(id) === at;
  };
  return all
    .filter(
      (p) =>
        p.ownerId === meId &&
        (!publicOnly || (p.isPublic === true && p.collaborative === false && !p.name.startsWith(BACKUP_PREFIX) && current(p.id))),
    )
    .map((p) => ({ id: p.id, name: p.name, trackCount: Number(p.trackCount ?? 0) }));
}

/** The friend's side of a library compare: the songs of their public owned playlists, each once.
 *  Never their Liked Songs (private on Spotify) or a private or followed playlist, nor a public one
 *  whose stored songs predate the list's snapshot (ownedPlaylists, lane 72730). */
async function publicLibrary(store: UserStore): Promise<Track[]> {
  const seen = new Map<string, Track>();
  for (const p of await ownedPlaylists(store, true)) {
    for (const t of await store.getPlaylistTracks(p.id)) if (!seen.has(t.id)) seen.set(t.id, t);
  }
  return [...seen.values()];
}

/** What the browser gets in place of a friend's playlist id (a public playlist id leads to its
 *  owner's Spotify profile, and /privacy says a friend never sees the Spotify ID): an HMAC of the
 *  pair and the id under a key HKDF derives from AUTH_SECRET for this purpose alone. Stable for the
 *  pair, useless outside it; the server maps it back by recomputing it over the friend's owned
 *  playlists. Null without a secret. */
export function playlistHandle(me: string, friend: string, playlistId: string, secret = process.env.AUTH_SECRET): string | null {
  if (!secret) return null;
  const key = Buffer.from(hkdfSync("sha256", secret, "", "lazyboy:friend-playlist:v1", 32));
  return createHmac("sha256", key).update(`${me}\n${friend}\n${playlistId}`).digest("base64url").slice(0, 22);
}

/** `theirs` is a handle from friendPlaylists, never a raw id. */
export type DiffSpec = { kind: "library" } | { kind: "playlists"; mine: string; theirs: string };

/** Both sides' songs for a spec, or a fixed refusal. My side is my own data in full (my library,
 *  or a playlist I own, private or not); the friend's side only their public owned playlists, and
 *  `theirs` must be the handle of one that is still public. Stamps the friend's audit of my read. */
async function readBoth(me: Uid, other: unknown, spec: DiffSpec): Promise<Answer<{ name: string; mine: Track[]; theirs: Track[] }>> {
  const f = await linkedFriend(me, other);
  if (!f) return { ok: false, error: NOT_LINKED };
  const store = await freshFriendStore(f);
  if (typeof store === "string") return { ok: false, error: store };
  if (!(await takeFriendRead(f.uid, Date.now()))) return { ok: false, error: READS_SPENT };
  const mineStore = forUser(me);
  let mine: Track[];
  try {
    if (spec.kind === "library") {
      mine = await mineStore.getLibraryTracks();
    } else {
      if (!(await ownedPlaylists(mineStore, false)).some((p) => p.id === spec.mine)) return { ok: false, error: "Pick one of your own playlists." };
      mine = await mineStore.getPlaylistTracks(spec.mine);
    }
  } catch {
    return { ok: false, error: "Couldn't read your library. Try again in a moment." };
  }
  let theirs: Track[];
  try {
    if (spec.kind === "library") {
      theirs = await publicLibrary(store);
    } else {
      const pick = (await ownedPlaylists(store, true)).find((p) => playlistHandle(me, f.uid, p.id) === spec.theirs);
      if (!pick) return { ok: false, error: "That playlist isn't available." };
      theirs = await store.getPlaylistTracks(pick.id);
    }
  } catch {
    return { ok: false, error: READ_FAILED };
  }
  // The reads take seconds: an unlink (or a disabled account) in that time drops the answer.
  if (!(await linkedFriend(me, f.uid))) return { ok: false, error: NOT_LINKED };
  await stampFriendRead(me, f.uid, Date.now()).catch(() => {});
  return { ok: true, name: f.name, mine, theirs };
}

/** Compare: songs only I have, only they have, and both, from the stores (FRIENDS.md §4). */
export async function compareWithFriend(me: Uid, other: unknown, spec: DiffSpec): Promise<Answer<FriendDiff>> {
  const r = await readBoth(me, other, spec);
  if (!r.ok) return r;
  const d = diffTracks(r.mine, r.theirs);
  return { ok: true, name: r.name, onlyMine: list(d.onlyMine), onlyTheirs: list(d.onlyTheirs), shared: list(d.shared) };
}

/** The uris of one side of a diff, recomputed (the client never sends uris to save), at most 2,000. */
export async function friendDiffUris(
  me: Uid,
  other: unknown,
  spec: DiffSpec,
  side: "onlyMine" | "onlyTheirs" | "shared",
): Promise<Answer<{ name: string; uris: string[]; total: number }>> {
  const r = await readBoth(me, other, spec);
  if (!r.ok) return r;
  const all = diffTracks(r.mine, r.theirs)[side];
  return { ok: true, name: r.name, uris: all.slice(0, LIST_CAP).map((t) => t.uri), total: all.length };
}

/** `id` is the playlist's id on my side and its handle (playlistHandle) on the friend's. */
export type PickPlaylist = { id: string; name: string; trackCount: number };
export type FriendPlaylists = { name: string; theirs: PickPlaylist[]; mine: PickPlaylist[] };

/** The friend's owned playlists (names and counts), and mine, for the playlist picker. */
export async function friendPlaylists(
  me: Uid,
  other: unknown,
): Promise<Answer<FriendPlaylists>> {
  const f = await linkedFriend(me, other);
  if (!f) return { ok: false, error: NOT_LINKED };
  const store = await freshFriendStore(f);
  if (typeof store === "string") return { ok: false, error: store };
  if (!(await takeFriendRead(f.uid, Date.now()))) return { ok: false, error: READS_SPENT };
  let mine;
  try {
    mine = await ownedPlaylists(forUser(me), false);
  } catch {
    return { ok: false, error: "Couldn't read your playlists. Try again in a moment." };
  }
  const theirs: PickPlaylist[] = [];
  try {
    for (const p of await ownedPlaylists(store, true)) {
      const id = playlistHandle(me, f.uid, p.id);
      if (!id) return { ok: false, error: READ_FAILED };
      theirs.push({ id, name: p.name, trackCount: p.trackCount });
    }
  } catch {
    return { ok: false, error: READ_FAILED };
  }
  if (!(await linkedFriend(me, f.uid))) return { ok: false, error: NOT_LINKED };
  await stampFriendRead(me, f.uid, Date.now()).catch(() => {});
  return { ok: true, name: f.name, theirs, mine };
}

// ── Queue a song (FRIENDS.md §6) ────────────────────────────────────────────────────────
// The held cap counts only my own songs waiting for this friend, and answers as the send limits
// do, so it says nothing about the friend's other senders or whether they are listening.
const refusal = (why: EnqueueRefusal, name: string): string =>
  why === "dnd"
    ? `${name} isn't taking songs right now.`
    : why === "limit" || why === "held-cap"
      ? "You've sent a lot of songs. Try again later."
      : NOT_LINKED;

export const premiumSentence = (name: string) =>
  `Not delivered: ${name}'s Spotify account can't take songs from apps (Spotify Premium is needed).`;

/** Queue one of MY songs for a linked friend. The sender learns "Sent to <name>" whether it went
 *  in at once or waits; only a song that will never arrive answers otherwise. */
export async function queueForFriend(
  me: Uid,
  other: unknown,
  track: { uri: unknown; title: unknown; artist: unknown },
): Promise<Answer<{ message: string }>> {
  const f = await linkedFriend(me, other);
  if (!f) return { ok: false, error: NOT_LINKED };
  if (typeof track.uri !== "string" || typeof track.title !== "string" || typeof track.artist !== "string") {
    return { ok: false, error: "That song isn't in your library." };
  }
  let found;
  try {
    found = (await forUser(me).findTrackWithPlaylists(track.title, track.artist)).track;
  } catch {
    return { ok: false, error: "Couldn't read your library. Try again in a moment." };
  }
  if (!found || found.uri !== track.uri) return { ok: false, error: "That song isn't in your library." };
  const id = randomUUID();
  const now = Date.now();
  const ins = await enqueueFriendSong(me, f.uid, { id, uri: found.uri, title: found.title, artist: found.artist }, now);
  if (!ins.ok) return { ok: false, error: refusal(ins.why, f.name) };
  const sent = { ok: true as const, message: `Sent to ${f.name}.` };
  // One immediate try with the friend's stored token, never refreshed. Anything that stops it
  // leaves the song held for their own step.
  let token;
  try {
    token = await freshStoredAccessToken(f.uid);
  } catch {
    return sent;
  }
  if (!token || !(await claimFriendSong(id, f.uid, Date.now()).catch(() => false))) return sent;
  const sp = spotifyClient(f.uid, token, false, "friend-queue");
  const outcome = await sendClaimed(id, found.uri, (uri) => sp.addToQueue(uri)).catch(() => "failed" as const);
  if (outcome === "premium") return { ok: false, error: premiumSentence(f.name) };
  if (outcome === "failed") return { ok: false, error: "Not delivered. Try again later." };
  return sent;
}
