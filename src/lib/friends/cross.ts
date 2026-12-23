// THE cross-user path (docs/FRIENDS.md §4). The only module that opens a database or reads a token
// of a uid other than the request's gated uid. Every function takes the gated uid `me` and the
// friend's uid as the client sent it, asks linkedFriend in the same request before any read of the
// friend, and returns only the computed answer, in fixed sentences on failure (a libSQL message can
// name the friend's database host). Static checks: tests/isolation/static.test.ts.
import "server-only";
import { randomUUID } from "node:crypto";
import { claimFriendSong, enqueueFriendSong, linkedFriend, stampFriendRead, type EnqueueRefusal } from "@/lib/app-db";
import { freshStoredAccessToken } from "@/lib/auth";
import { forUser, forUserAt, type UserStore } from "@/lib/db";
import { sendClaimed } from "@/lib/friends/deliver";
import type { Uid } from "@/lib/identity";
import { spotifyClient, type Track } from "@/lib/spotify";
import { diffTracks } from "@/lib/spotify/domain";

/** Songs per list in an answer; the counts beside them are the true sizes. */
export const LIST_CAP = 2000;

export const NOT_LINKED = "You're not linked with this person.";
export const READ_FAILED = "Couldn't read your friend's library. Try again in a moment.";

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

/** The friend's owned playlists (their id is the playlist owner), never the ones they follow. */
async function ownedPlaylists(store: UserStore): Promise<{ id: string; name: string; trackCount: number }[]> {
  const [meId, all] = await Promise.all([store.getMeId(), store.getStoredPlaylists()]);
  if (!meId) return [];
  return all
    .filter((p) => p.ownerId === meId)
    .map((p) => ({ id: p.id, name: p.name, trackCount: Number(p.trackCount ?? 0) }));
}

export type DiffSpec = { kind: "library" } | { kind: "playlists"; mine: string; theirs: string };

/** Both sides' songs for a spec, or a fixed refusal. `mine` must be a playlist I own, `theirs` one
 *  they own. Stamps the friend's audit of my read. */
async function readBoth(me: Uid, other: unknown, spec: DiffSpec): Promise<Answer<{ name: string; mine: Track[]; theirs: Track[] }>> {
  const f = await linkedFriend(me, other);
  if (!f) return { ok: false, error: NOT_LINKED };
  const mineStore = forUser(me);
  let mine: Track[];
  try {
    if (spec.kind === "library") {
      mine = await mineStore.getLibraryTracks();
    } else {
      if (!(await ownedPlaylists(mineStore)).some((p) => p.id === spec.mine)) return { ok: false, error: "Pick one of your own playlists." };
      mine = await mineStore.getPlaylistTracks(spec.mine);
    }
  } catch {
    return { ok: false, error: "Couldn't read your library. Try again in a moment." };
  }
  let theirs: Track[];
  try {
    const store = forUserAt(f.uid, f.dbName);
    if (spec.kind === "library") {
      theirs = await store.getLibraryTracks();
    } else {
      if (!(await ownedPlaylists(store)).some((p) => p.id === spec.theirs)) return { ok: false, error: "That playlist isn't one of theirs anymore." };
      theirs = await store.getPlaylistTracks(spec.theirs);
    }
  } catch {
    return { ok: false, error: READ_FAILED };
  }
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

export type PickPlaylist = { id: string; name: string; trackCount: number };
export type FriendPlaylists = { name: string; theirs: PickPlaylist[]; mine: PickPlaylist[] };

/** The friend's owned playlists (names and counts), and mine, for the playlist picker. */
export async function friendPlaylists(
  me: Uid,
  other: unknown,
): Promise<Answer<FriendPlaylists>> {
  const f = await linkedFriend(me, other);
  if (!f) return { ok: false, error: NOT_LINKED };
  let mine;
  try {
    mine = await ownedPlaylists(forUser(me));
  } catch {
    return { ok: false, error: "Couldn't read your playlists. Try again in a moment." };
  }
  let theirs;
  try {
    theirs = await ownedPlaylists(forUserAt(f.uid, f.dbName));
  } catch {
    return { ok: false, error: READ_FAILED };
  }
  return { ok: true, name: f.name, theirs, mine };
}

// ── Queue a song (FRIENDS.md §6) ────────────────────────────────────────────────────────
const refusal = (why: EnqueueRefusal, name: string): string =>
  why === "dnd"
    ? `${name} isn't taking songs right now.`
    : why === "limit"
      ? "You've sent a lot of songs. Try again later."
      : why === "held-cap"
        ? `${name} has a lot of songs waiting. Try again later.`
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
