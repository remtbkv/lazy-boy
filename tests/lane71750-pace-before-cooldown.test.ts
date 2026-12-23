// Lane 71750, 71735 row 7, from lane 71804's review: a paced client (a library scan, 500 ms
// between sends) checked the shared cooldown before it waited for its send slot, so a send queued
// behind another could wait out its slot and go into a cooldown that a 429 opened in the meantime.
// The slot comes first now, then the checks, and a cooldown wait takes a new slot when it ends.
// Fake clock; Spotify is a scripted fetch whose first answer is a 429 with Retry-After: 2.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", async (orig) => ({
  ...(await orig<typeof import("@/lib/db")>()),
  logSpotifyRequest: async () => {},
  getApiLogSummary: async () => ({ windows: [] }),
}));

const T0 = 1_800_000_000_000;
let sends: { at: number; path: string; status: number }[] = [];

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ now: T0 });
  sends = [];
  let first = true;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const path = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).pathname;
    const status = first ? 429 : 200;
    first = false;
    sends.push({ at: Date.now() - T0, path, status });
    return status === 429 ? new Response("", { status, headers: { "Retry-After": "2" } }) : Response.json({ ok: true });
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a paced client waits for its slot before it checks the cooldown", () => {
  it("a send queued behind a 429 waits out the cooldown, and sends stay 500 ms apart after it", async () => {
    const { HttpClient } = await import("@/lib/spotify/client");
    const http = new HttpClient("tok", true, "test", null, 500);
    const a = http.get("/me/playlists");
    const b = http.get("/me/tracks");
    await vi.advanceTimersByTimeAsync(10_000);
    await Promise.all([a, b]);

    // The 429 at 0 ms opens the shared cooldown until 2,250 ms (Retry-After 2 s + 250 ms).
    expect(sends[0]).toEqual({ at: 0, path: "/v1/me/playlists", status: 429 });
    const after = sends.slice(1);
    expect(after.map((s) => s.path).sort()).toEqual(["/v1/me/playlists", "/v1/me/tracks"]);
    // Before the fix the second request sent at 500 ms, inside the cooldown.
    for (const s of after) expect(s.at).toBeGreaterThanOrEqual(2_250);
    for (let i = 1; i < sends.length; i++) expect(sends[i].at - sends[i - 1].at).toBeGreaterThanOrEqual(500);
    expect(sends.map((s) => s.at)).toEqual([0, 2_250, 2_750]);
  });

  it("with no cooldown, parallel sends still leave 500 ms apart (control)", async () => {
    const { HttpClient } = await import("@/lib/spotify/client");
    const http = new HttpClient("tok", true, "test", null, 500);
    await vi.advanceTimersByTimeAsync(0);
    sends = [];
    vi.stubGlobal("fetch", async () => {
      sends.push({ at: Date.now() - T0, path: "", status: 200 });
      return Response.json({ ok: true });
    });
    const all = Promise.all([http.get("/a"), http.get("/b"), http.get("/c")]);
    await vi.advanceTimersByTimeAsync(5_000);
    await all;
    expect(sends.map((s) => s.at)).toEqual([0, 500, 1_000]);
  });
});
