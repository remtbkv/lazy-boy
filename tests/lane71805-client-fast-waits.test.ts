// Lane 71805, audit 71804 F4 (its probe, kept, with controls). Two waits of the FAST client (src/lib/spotify/client.ts)
// that its own header rules out ("Interactive paths ... must FAIL FAST"):
//  1. :210-225, a GET that times out is re-sent three more times, whatever the caller: 4 sends and
//     43 s (4 x 10 s timeouts + 0.5 + 1 + 1.5 s) before the error. On recently-played each re-send
//     is one more call counted against the app's daily quota (:193-195), and the cron's step that
//     made it was released at 15 s (sync/tick.ts stepMs).
//  2. :252-299, a 429 whose Retry-After is over 10 s: the fast caller sleeps 5.25 s and only then
//     throws, because the wait left is still over its 5 s cap (:181-183). The answer was known at
//     the 429.
// Harness: tests/lane70734-client-gaps.test.ts's (scripted fetch, fake timers), with the app
// database's counter mocked so the count is visible. Zero network, no store.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  logSpotifyRequest: vi.fn(async (_row: Record<string, unknown>) => {}),
  getApiLogSummary: vi.fn(async () => ({ windows: [] as { seconds: number; calls: number }[] })),
}));
vi.mock("@/lib/db", () => db);
const app = vi.hoisted(() => ({
  countRpCall: vi.fn(async (_uid: string, _day: string) => 1),
  extendCooldown: vi.fn(async (_bucket: string, _until: number) => {}),
}));
vi.mock("@/lib/app-db", () => app);
vi.mock("@/lib/isolation", () => ({ reportIsolation: async () => {} }));

import { HttpClient, SpotifyError } from "@/lib/spotify/client";

let sends = 0;
function track<T>(p: Promise<T>) {
  const state = { settled: false, error: undefined as unknown };
  void p.then(
    () => {
      state.settled = true;
    },
    (e) => {
      state.settled = true;
      state.error = e;
    },
  );
  return state;
}

let clock = Date.UTC(2026, 11, 19, 0, 0, 0);
beforeEach(() => {
  vi.useFakeTimers();
  clock += 6 * 60 * 60 * 1000; // past any cooldown an earlier case left in the module
  vi.setSystemTime(clock);
  sends = 0;
  app.countRpCall.mockClear();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("lane 71805 (71804 F4): the fast client's waits", () => {
  it("a harvest whose recently-played call times out is given up inside the step's 15 s, with no re-send counted", async () => {
    // Every send hangs until the client's own 10 s timeout.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        sends++;
        return new Promise<Response>((_, reject) =>
          setTimeout(() => reject(new DOMException("The operation was aborted due to timeout", "TimeoutError")), 10_000),
        );
      }) as unknown as typeof fetch,
    );
    const client = new HttpClient({ uid: "u1", accessToken: "tok" }, false, "harvest:change", "u1");
    const t = track(client.get("/me/player/recently-played?limit=50"));
    await vi.advanceTimersByTimeAsync(15_000);
    const at15 = { settled: t.settled, sends, counted: app.countRpCall.mock.calls.length };
    await vi.advanceTimersByTimeAsync(30_000);
    const at45 = { settled: t.settled, sends, counted: app.countRpCall.mock.calls.length };
    // Setup holds today: it does end, with the timeout, after four sends.
    expect(at45.settled).toBe(true);
    // Wanted: the fast caller has its answer inside the step's budget, and no re-send was counted
    // against the quota (the step counted the first send itself, sync/step.ts:210).
    expect(at15.settled).toBe(true);
    expect(at45.counted).toBe(0);
  });

  it("a fast caller handed Retry-After: 30 is refused at once, not after a 5.25 s sleep", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        sends++;
        return new Response("rate limited", { status: 429, headers: { "Retry-After": "30" } });
      }) as unknown as typeof fetch,
    );
    const t = track(new HttpClient("tok").get("/x"));
    await vi.advanceTimersByTimeAsync(1_000);
    const at1 = t.settled;
    await vi.advanceTimersByTimeAsync(5_000);
    // Setup holds today: refused with a 429 after one send.
    expect(t.settled).toBe(true);
    expect(t.error).toBeInstanceOf(SpotifyError);
    expect(sends).toBe(1);
    // Wanted: the refusal comes with the 429, since no wait this caller allows can outlast 30 s.
    expect(at1).toBe(true);
  });
});

describe("lane 71805 (71804 F4): what still waits", () => {
  const hanging = () =>
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        sends++;
        return new Promise<Response>((_, reject) =>
          setTimeout(() => reject(new DOMException("The operation was aborted due to timeout", "TimeoutError")), 10_000),
        );
      }) as unknown as typeof fetch,
    );

  it("a fast GET elsewhere that times out is sent once more, not three times", async () => {
    hanging();
    const t = track(new HttpClient("tok").get("/me/player"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.settled).toBe(true);
    expect(sends).toBe(2);
  });

  it("a patient GET still rides out three timeouts (4 sends)", async () => {
    hanging();
    const t = track(new HttpClient("tok", true).get("/playlists/p/items"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.settled).toBe(true);
    expect(sends).toBe(4);
  });

  it("a fast caller handed Retry-After: 8 still waits it out and sends again", async () => {
    let n = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        sends++;
        if (n++ === 0) return new Response("rate limited", { status: 429, headers: { "Retry-After": "8" } });
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
    );
    const t = track(new HttpClient("tok").get("/x"));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.settled).toBe(true);
    expect(t.error).toBeUndefined();
    expect(sends).toBe(2);
  });
});
