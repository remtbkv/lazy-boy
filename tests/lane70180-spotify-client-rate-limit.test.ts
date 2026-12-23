// Lane 70180 (findings 70125-1 to 70125-4): rate-limit rules in src/lib/spotify/client.ts that the
// file's own comments state and no test held (each line's mutant passed every test). Ported from
// lane 70125's client probes. Scripted global fetch per path, @/lib/db mocked as
// tests/adversarial/spotify-client.test.ts does; zero network, no store.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  logSpotifyRequest: vi.fn(async () => {}),
  setSpotifyCooldownUntil: vi.fn(async (_ms: number) => {}),
  getApiLogSummary: vi.fn(async () => ({ windows: [] as { seconds: number; calls: number }[] })),
}));
vi.mock("@/lib/db", () => db);
// Lane 71710 (converge): production persists a long ban per bucket in the app database.
const app = vi.hoisted(() => ({
  extendCooldown: vi.fn(async (_bucket: string, _until: number) => {}),
  countRpCall: vi.fn(async () => 0),
}));
vi.mock("@/lib/app-db", () => app);

import { HttpClient, SpotifyError, spotifyCooldownMs } from "@/lib/spotify/client";

type Step = () => Promise<Response>;

const fetchCalls: { url: string; method: string }[] = [];
const rl =
  (retryAfter: string, delayMs = 0): Step =>
  async () => {
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    return new Response("rate limited", { status: 429, headers: { "Retry-After": retryAfter } });
  };
const ok =
  (body: unknown): Step =>
  async () =>
    Response.json(body);

/** Steps per path, each path's list consumed in order. */
function scriptByPath(steps: Record<string, Step[]>) {
  const idx: Record<string, number> = {};
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: unknown, init: unknown) => {
      const path = new URL(String(url)).pathname.replace(/^\/v1/, "");
      fetchCalls.push({ url: path, method: (init as { method?: string })?.method ?? "GET" });
      const i = (idx[path] = (idx[path] ?? -1) + 1);
      const step = steps[path]?.[i];
      if (!step) return new Response("unscripted call", { status: 599 });
      return step();
    }) as unknown as typeof fetch,
  );
}

/** Watches a promise without awaiting it, so a case can assert it is still pending. */
function track<T>(p: Promise<T>) {
  const state = { settled: false, value: undefined as T | undefined, error: undefined as unknown };
  const done = p.then(
    (v) => {
      state.settled = true;
      state.value = v;
    },
    (e) => {
      state.settled = true;
      state.error = e;
    },
  );
  return { state, done };
}

let clock = Date.UTC(2026, 11, 10, 0, 0, 0);
beforeEach(() => {
  vi.useFakeTimers();
  clock += 6 * 60 * 60 * 1000; // past any cooldown (max 30 min) an earlier case left in the module
  vi.setSystemTime(clock);
  fetchCalls.length = 0;
  db.setSpotifyCooldownUntil.mockReset();
  db.setSpotifyCooldownUntil.mockImplementation(async () => {});
  app.extendCooldown.mockReset();
  app.extendCooldown.mockImplementation(async () => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("lane 70180: client.ts rate-limit rules (findings 70125-1 to 70125-4)", () => {
  it("70125-1: a short 429 landing after a hard ban does not shrink the shared window (Math.max)", async () => {
    // "Make every other request back off too": the hard ban sets the window to 30 min. A
    // concurrent request's later 429 with Retry-After 1 must not cut it to 1.25 s, or this
    // instance re-sends into the ban and /api/now-playing tells the poller 1 s.
    // Lane 71710 (converge): production's long ban cools its bucket alone, and spotifyCooldownMs()
    // reports the player bucket, so both requests are player paths (main used /a and /b).
    scriptByPath({ "/me/player/a": [rl("3600", 100)], "/me/player/b": [rl("1", 200), ok({ never: true })] });
    const c = new HttpClient("tok");
    const a = track(c.get("/me/player/a"));
    const b = track(c.get("/me/player/b"));
    await vi.advanceTimersByTimeAsync(10_000);
    await a.done;
    await b.done;
    expect((a.state.error as SpotifyError).status).toBe(429);
    expect(b.state.error).toBeInstanceOf(SpotifyError);
    expect(fetchCalls.map((f) => f.url)).toEqual(["/me/player/a", "/me/player/b"]); // b is not re-sent into the ban
    expect(spotifyCooldownMs()).toBeGreaterThan(29 * 60 * 1000);
  });

  it("70125-2: a hard ban answers only after its cooldown write lands (AWAITED)", async () => {
    // "AWAITED: this write is the entire cross-invocation mechanism, and a void'd promise right
    //  before `return` can be frozen with the invocation on Vercel"
    let release!: () => void;
    app.extendCooldown.mockImplementation(() => new Promise<void>((r) => (release = r)));
    scriptByPath({ "/x": [rl("3600")] });
    const t = track(new HttpClient("tok").get("/x"));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(app.extendCooldown).toHaveBeenCalledTimes(1); // production's per-bucket write (main: setSpotifyCooldownUntil)
    expect(t.state.settled).toBe(false); // still waiting on the persist
    release();
    await t.done;
    expect((t.state.error as SpotifyError).status).toBe(429);
  });

  it("70125-3: a patient caller rides out 12 short 429s and gives up on the 13th (RATE_LIMIT_RETRIES.patient)", async () => {
    // A clean, a library scan and Save queue's post-walk write are patient; Save queue's write is
    // the only copy of the walked queue.
    scriptByPath({ "/x": [...Array.from({ length: 12 }, () => rl("1")), ok({ v: 1 })] });
    const t = track(new HttpClient("tok", true).get<{ v: number }>("/x"));
    await vi.advanceTimersByTimeAsync(120_000);
    await t.done;
    expect(t.state.value).toEqual({ v: 1 });
    expect(fetchCalls).toHaveLength(13);

    fetchCalls.length = 0;
    vi.setSystemTime(Date.now() + 60 * 60 * 1000);
    scriptByPath({ "/y": [...Array.from({ length: 13 }, () => rl("1")), ok({ never: true })] });
    const u = track(new HttpClient("tok", true).get("/y"));
    await vi.advanceTimersByTimeAsync(120_000);
    await u.done;
    expect((u.state.error as SpotifyError).status).toBe(429);
    expect(fetchCalls).toHaveLength(13);
  });

  it("70125-4: a 503 on a POST is not re-sent, only a 429 is retried", async () => {
    // A 503 on add-items may have been applied, and "add items again = duplicate tracks"
    // (client.ts, GOTCHAS "POSTs are never blind-retried").
    scriptByPath({
      "/playlists/p/items": [async () => new Response("unavailable", { status: 503 }), ok({ snapshot_id: "s" })],
    });
    const t = track(new HttpClient("tok").post("/playlists/p/items", { uris: ["spotify:track:a"] }));
    await vi.advanceTimersByTimeAsync(10_000);
    await t.done;
    expect((t.state.error as SpotifyError).status).toBe(503);
    expect(fetchCalls).toHaveLength(1);
  });

  it("control: a 429 on a POST is retried on its Retry-After", async () => {
    // Spotify did not apply a throttled request, so re-sending it cannot duplicate tracks.
    scriptByPath({ "/playlists/p/items": [rl("1"), ok({ snapshot_id: "s" })] });
    const t = track(new HttpClient("tok").post<{ snapshot_id: string }>("/playlists/p/items", { uris: ["spotify:track:a"] }));
    await vi.advanceTimersByTimeAsync(10_000);
    await t.done;
    expect(t.state.value).toEqual({ snapshot_id: "s" });
    expect(fetchCalls.map((f) => f.method)).toEqual(["POST", "POST"]);
  });
});
