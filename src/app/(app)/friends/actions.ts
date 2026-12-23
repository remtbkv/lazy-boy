"use server";
// The Friends page's server actions (docs/FRIENDS.md §5). Each gates with requireActionUser()
// before anything else, then a per-user window, then one call. Every read of another person goes
// through src/lib/friends/cross.ts, which checks the link in the same request.
import { revalidatePath } from "next/cache";
import { unstable_rethrow } from "next/navigation";
import {
  acceptFriend,
  linkedFriends,
  redeemFriendCode,
  removeFriend,
  setDoNotDisturb,
  setFriendCode,
} from "@/lib/app-db";
import { forUser } from "@/lib/db";
import { friendCodeHash, newCheckNo, newFriendCode } from "@/lib/friends/code";
import { compareWithFriend, friendDiffUris, friendPlaylists, queueForFriend, type DiffSpec, type FriendDiff, type FriendPlaylists } from "@/lib/friends/cross";
import { CODE_TTL_MS, friendName, normalizeCode } from "@/lib/friends/links";
import { friendsLinkingOn, signupsMode, type Uid } from "@/lib/identity";
import { requireActionUser } from "@/lib/require-user";
import { getSpotify } from "@/lib/session";
import { allowUserCall, LIBRARY_WRITE_LIMIT, PLAYER_LIMIT } from "@/lib/user-bucket";

type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string; retry?: true };

const OFF = { ok: false, error: "Friends are off right now." } as const;
/** FRIENDS_LINKING off (identity.ts friendsLinkingOn): no code made, entered or accepted. */
const LINKING_SOON = "Linking with friends opens soon.";
const LINKING_OFF = { ok: false, error: LINKING_SOON } as const;
const BUSY = { ok: false, error: "Too many tries in a minute. Wait a moment and try again." } as const;
const NO_NAME = { ok: false, error: "Type the name your friend will see." } as const;
const CODE_REFUSED = { ok: false, error: "That code didn't work. Check it, or ask your friend for a new one." } as const;

const windowed = (name: string, uid: Uid, limit: number) => allowUserCall(name, uid, Date.now(), limit, 60_000);
const failed = (e: unknown, sentence: string): { ok: false; error: string } => {
  unstable_rethrow(e);
  return { ok: false, error: sentence };
};

/** Make (or replace) my friend code; the plain code is shown once. */
export async function createFriendCodeAction(name: string): Promise<Result<{ code: string; expiresAt: number }>> {
  try {
    const user = await requireActionUser();
    if ("ok" in user) return user;
    if (signupsMode() !== "invite") return OFF;
    if (!friendsLinkingOn()) return LINKING_OFF;
    if (!windowed("friend-code", user.uid, 5)) return BUSY;
    const n = friendName(name);
    if (!n) return NO_NAME;
    const code = newFriendCode();
    const hash = friendCodeHash(code);
    if (!hash) return OFF;
    const now = Date.now();
    const expiresAt = now + CODE_TTL_MS;
    if (!(await setFriendCode(user.uid, hash, n, expiresAt, now))) return OFF;
    return { ok: true, code, expiresAt };
  } catch (e) {
    return failed(e, "Couldn't make a code. Try again in a moment.");
  }
}

/** Enter a friend's code: a request they accept once I tell them the check number. */
export async function redeemFriendCodeAction(code: string, name: string): Promise<Result> {
  try {
    const user = await requireActionUser();
    if ("ok" in user) return user;
    if (signupsMode() !== "invite") return OFF;
    if (!friendsLinkingOn()) return LINKING_OFF;
    if (!windowed("friend-code", user.uid, 5)) return BUSY;
    const n = friendName(name);
    if (!n) return NO_NAME;
    const c = normalizeCode(code);
    const hash = c ? friendCodeHash(c) : null;
    if (!hash) return CODE_REFUSED;
    const r = await redeemFriendCode(user.uid, hash, n, newCheckNo(), Date.now());
    if (!r.ok) return r.why === "my-cap" ? { ok: false, error: "You're at 5 friends. Remove one first." } : CODE_REFUSED;
    revalidatePath("/friends");
    return { ok: true };
  } catch (e) {
    return failed(e, "Couldn't send the request. Try again in a moment.");
  }
}

const NOT_OPEN = { ok: false, error: "That request isn't open anymore." } as const;

/** Accept a request made to me with the number the asker read out, or decline it (`checkNo` null).
 *  Three wrong numbers delete the request. */
export async function answerFriendAction(other: string, checkNo: string | null): Promise<Result> {
  try {
    const user = await requireActionUser();
    if ("ok" in user) return user;
    if (signupsMode() !== "invite") return OFF;
    if (!windowed("friend-answer", user.uid, 10)) return BUSY;
    if (checkNo === null) {
      if (!(await removeFriend(user.uid, other))) return NOT_OPEN;
    } else {
      if (!friendsLinkingOn()) return LINKING_OFF;
      const r = await acceptFriend(user.uid, other, typeof checkNo === "string" ? checkNo.trim() : "", Date.now());
      if (r === "wrong") return { ok: false, error: "That number doesn't match. Ask your friend to read it again." };
      if (r === "dead") {
        revalidatePath("/friends");
        return { ok: false, error: "Wrong number too many times. The request is gone; ask your friend for a new one." };
      }
      if (r !== "linked") return NOT_OPEN;
    }
    revalidatePath("/friends");
    return { ok: true };
  } catch (e) {
    return failed(e, "Couldn't answer. Try again in a moment.");
  }
}

/** Cancel my request, or unlink: the pair's row and its queued songs go. Allowed under any SIGNUPS. */
export async function removeFriendAction(other: string): Promise<Result> {
  try {
    const user = await requireActionUser();
    if ("ok" in user) return user;
    if (!windowed("friend-answer", user.uid, 10)) return BUSY;
    await removeFriend(user.uid, other);
    revalidatePath("/friends");
    return { ok: true };
  } catch (e) {
    return failed(e, "Couldn't remove. Try again in a moment.");
  }
}

export async function setDoNotDisturbAction(on: boolean): Promise<Result> {
  try {
    const user = await requireActionUser();
    if ("ok" in user) return user;
    await setDoNotDisturb(user.uid, on === true, Date.now());
    revalidatePath("/friends");
    return { ok: true };
  } catch (e) {
    return failed(e, "Couldn't change Do not disturb. Try again in a moment.");
  }
}

const COMPARE_LIMIT = 10;

function specOf(input: unknown): DiffSpec | null {
  if (typeof input !== "object" || input === null) return null;
  const s = input as Record<string, unknown>;
  if (s.kind === "library") return { kind: "library" };
  if (s.kind === "playlists" && typeof s.mine === "string" && typeof s.theirs === "string") return { kind: "playlists", mine: s.mine, theirs: s.theirs };
  return null;
}

export async function compareLibrariesAction(other: string): Promise<Result<FriendDiff>> {
  try {
    const user = await requireActionUser();
    if ("ok" in user) return user;
    if (!windowed("friend-compare", user.uid, COMPARE_LIMIT)) return BUSY;
    return await compareWithFriend(user.uid, other, { kind: "library" });
  } catch (e) {
    return failed(e, "Couldn't compare. Try again in a moment.");
  }
}

export async function friendPlaylistsAction(other: string): Promise<Result<FriendPlaylists>> {
  try {
    const user = await requireActionUser();
    if ("ok" in user) return user;
    if (!windowed("friend-compare", user.uid, COMPARE_LIMIT)) return BUSY;
    return await friendPlaylists(user.uid, other);
  } catch (e) {
    return failed(e, "Couldn't load the playlists. Try again in a moment.");
  }
}

export async function comparePlaylistsAction(other: string, mine: string, theirs: string): Promise<Result<FriendDiff>> {
  try {
    const user = await requireActionUser();
    if ("ok" in user) return user;
    if (!windowed("friend-compare", user.uid, COMPARE_LIMIT)) return BUSY;
    if (typeof mine !== "string" || typeof theirs !== "string") return { ok: false, error: "Pick two playlists." };
    return await compareWithFriend(user.uid, other, { kind: "playlists", mine, theirs });
  } catch (e) {
    return failed(e, "Couldn't compare. Try again in a moment.");
  }
}

const SIDES = new Set(["onlyMine", "onlyTheirs", "shared"]);

/** Save one side of a comparison as a new playlist on MY account, recomputed from the stores. */
export async function saveFriendDiffAction(
  other: string,
  spec: unknown,
  side: string,
  name: string,
): Promise<Result<{ count: number; cut: boolean }>> {
  try {
    const user = await requireActionUser();
    if ("ok" in user) return user;
    if (!allowUserCall("library-write", user.uid, Date.now(), LIBRARY_WRITE_LIMIT.limit, LIBRARY_WRITE_LIMIT.windowMs)) {
      return { ok: false, error: "Too many library changes in a minute. Wait a moment and try again." };
    }
    const s = specOf(spec);
    if (!s || !SIDES.has(side)) return { ok: false, error: "Nothing to save." };
    const title = friendName(name) ?? "From a friend";
    const r = await friendDiffUris(user.uid, other, s, side as "onlyMine" | "onlyTheirs" | "shared");
    if (!r.ok) return r;
    if (r.uris.length === 0) return { ok: false, error: "Nothing to save." };
    const sp = await getSpotify(user.uid, "action:saveFriendDiff");
    const made = await sp.createFromUris(title, r.uris);
    try {
      const store = forUser(user.uid);
      await store.upsertStoredPlaylist({ id: made.id, name: made.name, ownerId: await store.getMeId(), image: null, trackCount: made.count });
    } catch {
      /* the next sync picks it up */
    }
    revalidatePath("/playlists");
    return { ok: true, count: made.count, cut: r.total > r.uris.length };
  } catch (e) {
    return failed(e, "Couldn't save the playlist. Try again in a moment.");
  }
}

/** Queue one of my songs for a linked friend (FRIENDS.md §6). */
export async function queueForFriendAction(other: string, track: { uri: string; title: string; artist: string }): Promise<Result<{ message: string }>> {
  try {
    const user = await requireActionUser();
    if ("ok" in user) return user;
    if (!allowUserCall("player", user.uid, Date.now(), PLAYER_LIMIT.limit, PLAYER_LIMIT.windowMs)) {
      return { ok: false, error: "Too many player commands in a minute. Wait a moment and try again." };
    }
    if (typeof track !== "object" || track === null) return { ok: false, error: "That song isn't in your library." };
    const r = await queueForFriend(user.uid, other, track);
    if (r.ok) revalidatePath("/friends");
    return r;
  } catch (e) {
    return failed(e, "Not delivered. Try again later.");
  }
}

/** My linked friends, for the track menu's "Queue for a friend". */
export async function linkedFriendsAction(): Promise<Result<{ friends: { uid: string; name: string }[] }>> {
  try {
    const user = await requireActionUser();
    if ("ok" in user) return user;
    return { ok: true, friends: await linkedFriends(user.uid) };
  } catch (e) {
    return failed(e, "Couldn't load your friends.");
  }
}
