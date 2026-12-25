// Lane 70243 (finding 70159-4, from lane 70159's hand-mutant audit of (app)/actions.ts). withActionLock
// releases its lock "on every exit, so a finished or failed run never blocks the next for the TTL", and
// awaits the release before the action answers. On the local SQLite file the release always lands before
// the next statement, so an unawaited release (`void store.releaseLock(...)`) passed every test; on the
// real store a release still in flight when the action answers (or one frozen with the function after the
// response) leaves the next click answering "already running" for up to 5 minutes. This file delays the
// store's releaseLock by 50 ms to make the order observable.
//
// Also pinned here: the compare-save lock is per comparison (two different comparisons saved at once both
// run, as lane 8310 pins for Merge's source sets), and a one-playlist merge and an empty comparison are
// refused before any Spotify call.
//
// Control: the same comparison saved twice at once runs once and answers busy once. It holds with the
// release unawaited, with a global compare key and with either refusal loosened.
//
// Real actions -> getSpotify -> Service -> Resources -> HttpClient over a scripted fetch; the store is
// the throwaway SQLite file from tests/setup.ts with releaseLock wrapped.
import { afterEach, describe, expect, it, vi } from "vitest";
import { ownerStore } from "./owner-store";

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({
  unstable_rethrow: () => {},
  redirect: () => {
    throw new Error("REDIRECT /login");
  },
}));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requireActionUser: async () => ({ uid: ownerUid(), admin: true }) };
});
vi.mock("@/lib/auth", async () => {
  const { ownerUid } = await import("./owner-store");
  const t = async () => ({ uid: ownerUid(), accessToken: "t" });
  return {
    signIn: async () => {},
    signOut: async () => {},
    spotifyAccessTokenFor: t,
    readSpotifyAccessToken: t,
    getValidAccessTokenFor: t,
  };
});
// The store, with each lock release taking 50 ms (a remote store's round trip).
vi.mock("@/lib/db", async (importOriginal) => {
  const db = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...db,
    forUser: (uid: Parameters<typeof db.forUser>[0]) => {
      const s = db.forUser(uid);
      return {
        ...s,
        releaseLock: async (...a: Parameters<typeof s.releaseLock>) => {
          await new Promise((r) => setTimeout(r, 50));
          return s.releaseLock(...a);
        },
      };
    },
  };
});

// Source reads answer 404 (a failed merge); a create answers a new id and an add answers a snapshot.
function scriptedSpotify() {
  const s = { created: 0, calls: [] as string[] };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/v1", "");
    s.calls.push(`${method} ${path}`);
    await new Promise((r) => setTimeout(r, 20));
    if (method === "POST" && path === "/me/playlists") {
      s.created++;
      return Response.json({ id: `l70243c${s.created}` }, { status: 201 });
    }
    if (method === "POST" && /^\/playlists\/[^/]+\/items$/.test(path)) {
      return Response.json({ snapshot_id: "s" }, { status: 201 });
    }
    return Response.json({ error: { status: 404, message: "gone" } }, { status: 404 });
  });
  return s;
}

describe("70243 (finding 70159-4): the action lock with a store whose release takes a round trip", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("a failed merge has released its lock by the time it answers", async () => {
    scriptedSpotify();
    const { mergeAction } = await import("@/app/(app)/actions");
    const out = await mergeAction(process.env.OWNER_UID as string, ["l70243m1", "l70243m2"]);
    const free = await ownerStore().acquireLock("merge:l70243m1,l70243m2", 60_000);
    expect(out.ok).toBe(false);
    expect(free).not.toBeNull();
  });

  it("a compare save run again right after the first answers runs (released before answering)", async () => {
    const s = scriptedSpotify();
    const { saveCompareDiffAction } = await import("@/app/(app)/actions");
    const first = await saveCompareDiffAction(process.env.OWNER_UID as string, "l70243 A minus B", ["spotify:track:k1"]);
    const second = await saveCompareDiffAction(process.env.OWNER_UID as string, "l70243 A minus B", ["spotify:track:k1"]);
    expect(first).toEqual({ ok: true, count: 1 });
    expect(second).toEqual({ ok: true, count: 1 });
    expect(s.created).toBe(2);
  });

  it("two different comparisons saved at once both run (the lock is per comparison)", async () => {
    const s = scriptedSpotify();
    const { saveCompareDiffAction } = await import("@/app/(app)/actions");
    const out = await Promise.all([
      saveCompareDiffAction(process.env.OWNER_UID as string, "l70243 C minus D", ["spotify:track:k1"]),
      saveCompareDiffAction(process.env.OWNER_UID as string, "l70243 E minus F", ["spotify:track:k2"]),
    ]);
    expect(out).toEqual([
      { ok: true, count: 1 },
      { ok: true, count: 1 },
    ]);
    expect(s.created).toBe(2);
  });

  it("an empty comparison is refused before any Spotify call", async () => {
    const s = scriptedSpotify();
    const { saveCompareDiffAction } = await import("@/app/(app)/actions");
    expect(await saveCompareDiffAction(process.env.OWNER_UID as string, "l70243 A minus A", [])).toEqual({ ok: false, error: "Nothing to save." });
    expect(s.calls).toEqual([]);
  });

  it("a merge of one playlist is refused before any Spotify call", async () => {
    const s = scriptedSpotify();
    const { mergeAction } = await import("@/app/(app)/actions");
    expect(await mergeAction(process.env.OWNER_UID as string, ["l70243m1"])).toEqual({ ok: false, error: "Pick at least two playlists." });
    expect(s.calls).toEqual([]);
  });

  it("control: the same comparison saved twice at once runs once and answers busy once", async () => {
    const s = scriptedSpotify();
    const { saveCompareDiffAction } = await import("@/app/(app)/actions");
    const out = await Promise.all([
      saveCompareDiffAction(process.env.OWNER_UID as string, "l70243 G minus H", ["spotify:track:k3"]),
      saveCompareDiffAction(process.env.OWNER_UID as string, "l70243 G minus H", ["spotify:track:k3"]),
    ]);
    expect(out).toContainEqual({ ok: true, count: 1 });
    expect(out).toContainEqual({ ok: false, error: "A save of this comparison is already running." });
    expect(s.created).toBe(1);
  });
});
