// Lane 70252 (review of lane 70243, finding 70159-4). withActionLock holds its lock until the run ends
// (`return await run();` inside the try whose finally releases). Lane 70243's control fires two saves
// in the same tick, so both acquires happen before any release; review mutant R43-b (`return run();`,
// the finally then releases while the run is still going) left all of lane 70243's and lane 8310's
// cases green. Here the second save comes 200 ms into a first save that is still waiting on Spotify:
// at main it is refused as busy, and on R43-b it runs a second save.
import { afterEach, describe, expect, it, vi } from "vitest";
import { copy } from "./copy-text";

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

// The first playlist create waits until `gate.open()`; every later call answers at once.
function scriptedSpotify() {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  const s = { created: 0, open };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/v1", "");
    if (method === "POST" && path === "/me/playlists") {
      s.created++;
      if (s.created === 1) await opened;
      return Response.json({ id: `l70252c${s.created}` }, { status: 201 });
    }
    if (method === "POST" && /^\/playlists\/[^/]+\/items$/.test(path)) {
      return Response.json({ snapshot_id: "s" }, { status: 201 });
    }
    return Response.json({ error: { status: 404, message: "gone" } }, { status: 404 });
  });
  return s;
}

describe("70252: the compare-save lock is held for the whole run", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("a second save 200 ms into a running save of the same comparison is refused as busy", async () => {
    const s = scriptedSpotify();
    const { saveCompareDiffAction } = await import("@/app/(app)/actions");
    const first = saveCompareDiffAction(process.env.OWNER_UID as string, "l70252 A minus B", ["spotify:track:k1"]);
    first.catch(() => {});
    await new Promise((r) => setTimeout(r, 200));
    const second = await saveCompareDiffAction(process.env.OWNER_UID as string, "l70252 A minus B", ["spotify:track:k1"]);
    s.open();
    expect(await first).toEqual({ ok: true, count: 1 });
    expect(second).toEqual({ ok: false, error: copy("CP14") });
    expect(s.created).toBe(1);
  });

  // Control (lane 70334): once the first save has answered, the same comparison saves again. It holds
  // at main and on R43-b2 (both release by the time the action answers), and goes red only if the lock
  // is never released.
  it("a save of the same comparison after the first has answered runs", async () => {
    const s = scriptedSpotify();
    const { saveCompareDiffAction } = await import("@/app/(app)/actions");
    const first = saveCompareDiffAction(process.env.OWNER_UID as string, "l70252 C minus D", ["spotify:track:k2"]);
    s.open();
    expect(await first).toEqual({ ok: true, count: 1 });
    expect(await saveCompareDiffAction(process.env.OWNER_UID as string, "l70252 C minus D", ["spotify:track:k2"])).toEqual({ ok: true, count: 1 });
    expect(s.created).toBe(2);
  });
});
