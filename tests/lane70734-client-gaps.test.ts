// Lane 70734, findings 70734-1 to 70734-4: src/lib/spotify/client.ts rules that a one-line mutant broke
// while the full npm test still passed at dc08bc65. Each case passes at HEAD and fails on its mutant
// (named in the case). Harness as tests/adversarial/spotify-client.test.ts: a scripted global fetch,
// @/lib/db mocked, fake timers, the clock moved 6 h per case so an earlier case's module-scoped
// cooldown has expired. ZERO network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  logSpotifyRequest: vi.fn(async (_row: Record<string, unknown>) => {}),
  setSpotifyCooldownUntil: vi.fn(async () => {}),
  getApiLogSummary: vi.fn(async () => ({ windows: [] as { seconds: number; calls: number }[] })),
}));
vi.mock("@/lib/db", () => db);

import { HttpClient, SpotifyError } from "@/lib/spotify/client";

type Step = () => Response | Promise<Response>;
type Init = { method?: string; signal?: AbortSignal };
const calls: { url: string; init: Init }[] = [];

function script(...steps: Step[]) {
  let i = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: unknown, init: unknown) => {
      calls.push({ url: String(url), init: (init ?? {}) as Init });
      const step = steps[i++];
      if (!step) return new Response("unscripted call", { status: 599 });
      return step();
    }) as unknown as typeof fetch,
  );
}
const ok = (body: unknown): Step => () => new Response(JSON.stringify(body), { status: 200 });
const rl = (retryAfter: string): Step => () =>
  new Response("rate limited", { status: 429, headers: { "Retry-After": retryAfter } });
const boom = (): Step => () => Promise.reject(new TypeError("fetch failed"));

let clock = Date.UTC(2026, 11, 12, 0, 0, 0);
beforeEach(() => {
  vi.useFakeTimers();
  clock += 6 * 60 * 60 * 1000;
  vi.setSystemTime(clock);
  calls.length = 0;
  db.logSpotifyRequest.mockClear();
  db.setSpotifyCooldownUntil.mockClear();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("lane 70734: client.ts rules without a test (findings 70734-1 to 70734-4)", () => {
  it("70734-1: a patient caller refused by a long cooldown gets a 429, the status the cron tick skips on", async () => {
    // cron/sync/route.ts answers a SpotifyError 429 as `skipped: "rate-limited"` and anything else as a
    // 500 that cron-job.org counts toward disabling the job; its library scan runs on a patient client.
    // Mutant: client.ts:126 `new SpotifyError(429, ...long cooldown...)` as 503.
    script(rl("121"), ok({ never: true }));
    await new HttpClient("tok-a").get("/x").catch(() => {});
    const err = await new HttpClient("tok-b", true).get("/y").catch((e) => e);
    expect(err).toBeInstanceOf(SpotifyError);
    expect((err as SpotifyError).status).toBe(429);
    expect(calls).toHaveLength(1);
  });

  it("70734-2: every request carries the 10 s timeout signal (fail fast instead of hanging)", async () => {
    // client.ts:144-145 "Fail fast instead of hanging a request (and anything awaiting it)."
    // Mutant: `AbortSignal.timeout(10000)` as 60000.
    const timeout = vi.spyOn(AbortSignal, "timeout");
    script(ok({ v: 1 }));
    await new HttpClient("tok").get("/x");
    expect(timeout.mock.calls).toEqual([[10_000]]);
    expect(calls[0].init.signal).toBe(timeout.mock.results[0].value);
  });

  it("70734-3: a network error is logged once per attempt, as status 0, so every call is counted", async () => {
    // client.ts:148 "Log the failed attempt too (network error / timeout)"; /usage counts status 0
    // as an error (db.ts getSpotifyCallBreakdown). Mutant: the catch block's logSpotifyRequest dropped.
    script(boom(), boom(), boom(), boom());
    // A patient client: since lane 71805 (audit 71804 F4) a fast one sends a failed GET twice only.
    const t = new HttpClient("tok", true, "srcN").get("/x").catch((e) => e);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await t).toBeInstanceOf(TypeError);
    expect(calls).toHaveLength(4);
    expect(db.logSpotifyRequest.mock.calls.map((c) => c[0])).toEqual(
      Array.from({ length: 4 }, () =>
        expect.objectContaining({ method: "GET", path: "/x", status: 0, retryAfter: null, source: "srcN" }),
      ),
    );
  });

  it("70734-4: getAll follows next past a total that undercounts, and stops only at the last page", async () => {
    // client.ts:277 "Follow `next` links to collect every item": a playlist that grows during a
    // scan reports the old total on its first page. Mutant: `url = items.length < total ? page.next : null`.
    script(
      ok({ items: [1, 2], next: "https://api.spotify.com/v1/x?offset=2", total: 2 }),
      ok({ items: [3], next: null, total: 3 }),
      ok({ never: true }),
    );
    expect(await new HttpClient("tok").getAll<number>("/x")).toEqual([1, 2, 3]);
    expect(calls).toHaveLength(2);
  });
});
