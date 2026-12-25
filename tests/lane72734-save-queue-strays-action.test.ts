// Lane 72734, item 2, the action's half: saveQueueAction hands the walk the stray pairs kept in the
// user's store (meta queue_strays) and keeps what the walk says is still queued. A pair an earlier
// stopped walk left ([sentinel, song]) was saved as two real songs by the next Save queue.
//
// Real saveQueueAction -> Service -> HttpClient over a scripted player behind a stubbed fetch (the
// lane 8357 harness), on the throwaway owner store; never a real device.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetStore } from "./adversarial/helpers";
import { ownerStore } from "./owner-store";

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/cache", () => ({ revalidatePath: () => {}, revalidateTag: () => {} }));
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
  const t = () => ({ uid: ownerUid(), accessToken: "t" });
  return {
    signIn: async () => {},
    signOut: async () => {},
    spotifyAccessTokenFor: async () => t(),
    readSpotifyAccessToken: async () => t(),
    getValidAccessTokenFor: async () => t(),
  };
});

const uri = (id: string) => `spotify:track:${id}`;
const SENTINEL = uri("6sVK7RXMHRGxAefiqEGEbP");

function scriptedPlayer(current: string, queue: string[]) {
  const p = { playing: current as string | null, startedAt: Date.now() - 42_000, queue: [...queue], saved: [] as string[] };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/v1", "");
    if (method === "GET" && path === "/me/player") {
      if (!p.playing) return new Response(null, { status: 204 });
      const id = p.playing.split(":")[2];
      return Response.json({
        is_playing: true,
        progress_ms: Date.now() - p.startedAt,
        repeat_state: "off",
        item: { id, uri: p.playing, type: "track", name: id, artists: [{ name: "a" }], album: { name: "al", images: [] }, duration_ms: 200_000 },
        device: { volume_percent: 50 },
      });
    }
    if (method === "POST" && path === "/me/player/queue") {
      p.queue.push(url.searchParams.get("uri")!);
      return new Response(null, { status: 204 });
    }
    if (method === "POST" && path === "/me/player/next") {
      p.playing = p.queue.shift() ?? null;
      p.startedAt = Date.now();
      return new Response(null, { status: 204 });
    }
    if (method === "PUT" && path.startsWith("/me/player/")) return new Response(null, { status: 204 });
    if (method === "POST" && path === "/me/playlists") return Response.json({ id: "pl1", name: "n" }, { status: 201 });
    if (method === "POST" && path.endsWith("/items")) {
      p.saved.push(...(JSON.parse(String(init?.body ?? "{}")) as { uris: string[] }).uris);
      return Response.json({ snapshot_id: "s" }, { status: 201 });
    }
    return new Response("unscripted", { status: 500 });
  });
  return p;
}

describe("72734-2: saveQueueAction keeps the stray pairs", () => {
  let clock = Date.now();
  beforeEach(async () => {
    await resetStore();
    vi.useFakeTimers({ now: clock + 3_600_000 });
  });
  afterEach(() => {
    clock = Date.now();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("a stored stray's pair is skipped, and a walk that met its end clears the record", async () => {
    const store = ownerStore();
    const old = uri("old");
    await store.setQueueStrays([old]);
    const p = scriptedPlayer(uri("cur"), [uri("q0"), SENTINEL, old, uri("q1")]);
    const { saveQueueAction } = await import("@/app/(app)/actions");
    const run = saveQueueAction(process.env.OWNER_UID as string);
    run.catch(() => {});
    await vi.runAllTimersAsync();
    const out = await run;
    expect(out).toMatchObject({ ok: true, count: 2 });
    expect(p.saved).toEqual([uri("q0"), uri("q1")]);
    expect(await store.getQueueStrays()).toEqual([]);
  });
});
