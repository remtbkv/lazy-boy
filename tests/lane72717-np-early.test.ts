// Lane 72717: the (app) layout's inline script sends the first /api/now-playing request with the HTML, and the
// provider's first poll takes its answer once (src/lib/np-early.ts). The risks held here: an answer used twice, an
// old answer shown as current, a failed request left as a dead answer instead of a fetch, a slot another script
// planted with the wrong shape, and the script itself failing to fill the slot.
import { afterEach, describe, expect, it } from "vitest";
import { earlyNowPlayingWaiting, NP_EARLY_KEY, NP_EARLY_MAX_AGE_MS, NP_EARLY_SCRIPT, takeEarlyNowPlaying } from "@/lib/np-early";

type W = Record<string, unknown>;
const g = globalThis as unknown as W;
const hadWindow = "window" in g;

function withWindow(slot: unknown): W {
  const w: W = { [NP_EARLY_KEY]: slot };
  g.window = w;
  return w;
}

afterEach(() => {
  if (!hadWindow) delete g.window;
});

const answer = (got: number) => Promise.resolve({ r: new Response(JSON.stringify({ playing: null }), { status: 200 }), got });

describe("takeEarlyNowPlaying", () => {
  it("hands the answer out once, with when it was sent and when it arrived", async () => {
    const w = withWindow({ at: 1_000, p: answer(1_400) });
    const first = takeEarlyNowPlaying(2_000);
    expect(first).not.toBeNull();
    const a = await first!;
    expect(a?.sentAt).toBe(1_000);
    expect(a?.gotAt).toBe(1_400);
    expect(await a!.res.json()).toEqual({ playing: null });
    expect(w[NP_EARLY_KEY]).toBeUndefined();
    expect(takeEarlyNowPlaying(2_000)).toBeNull();
  });

  it("refuses a request older than the age limit, and clears it", () => {
    const w = withWindow({ at: 1_000, p: answer(1_100) });
    expect(takeEarlyNowPlaying(1_000 + NP_EARLY_MAX_AGE_MS + 1)).toBeNull();
    expect(w[NP_EARLY_KEY]).toBeUndefined();
  });

  it("takes a request exactly at the age limit", () => {
    withWindow({ at: 1_000, p: answer(1_100) });
    expect(takeEarlyNowPlaying(1_000 + NP_EARLY_MAX_AGE_MS)).not.toBeNull();
  });

  it("refuses a request stamped after now (a clock stepped back)", () => {
    withWindow({ at: 5_000, p: answer(5_100) });
    expect(takeEarlyNowPlaying(4_000)).toBeNull();
  });

  it("answers null for a request that failed on the network, so the poll fetches itself", async () => {
    withWindow({ at: 1_000, p: Promise.resolve(null) });
    expect(await takeEarlyNowPlaying(1_500)).toBeNull();
    withWindow({ at: 1_000, p: Promise.reject(new Error("boom")) });
    expect(await takeEarlyNowPlaying(1_500)).toBeNull();
  });

  it("answers null with no slot, and for a slot of the wrong shape", () => {
    withWindow(undefined);
    expect(takeEarlyNowPlaying(1_000)).toBeNull();
    withWindow({ at: "soon", p: answer(1) });
    expect(takeEarlyNowPlaying(1_000)).toBeNull();
    withWindow({ at: 1_000 });
    expect(takeEarlyNowPlaying(1_000)).toBeNull();
  });
});

describe("NP_EARLY_SCRIPT", () => {
  it("fills the slot with one no-store request to /api/now-playing that takeEarlyNowPlaying reads", async () => {
    const calls: [string, RequestInit | undefined][] = [];
    const w: W = {};
    const fakeFetch = (url: string, init?: RequestInit) => {
      calls.push([url, init]);
      return Promise.resolve(new Response("{}", { status: 200 }));
    };
    new Function("window", "fetch", NP_EARLY_SCRIPT)(w, fakeFetch);
    expect(calls).toEqual([["/api/now-playing", { cache: "no-store" }]]);
    g.window = w;
    const a = await takeEarlyNowPlaying();
    expect(a?.res.status).toBe(200);
    expect(typeof a?.gotAt).toBe("number");
  });

  it("leaves no slot, and throws nothing, where fetch is missing", () => {
    const w: W = {};
    expect(() => new Function("window", "fetch", NP_EARLY_SCRIPT)(w, undefined)).not.toThrow();
    expect(w[NP_EARLY_KEY]).toBeUndefined();
  });

  it("turns a failed request into a null answer, not a rejection", async () => {
    const w: W = {};
    new Function("window", "fetch", NP_EARLY_SCRIPT)(w, () => Promise.reject(new Error("offline")));
    g.window = w;
    expect(await takeEarlyNowPlaying()).toBeNull();
  });
});

describe("earlyNowPlayingWaiting", () => {
  it("is true for a young slot, without taking it", () => {
    const w = withWindow({ at: 1_000, p: answer(1_100) });
    expect(earlyNowPlayingWaiting(1_000 + NP_EARLY_MAX_AGE_MS)).toBe(true);
    expect(w[NP_EARLY_KEY]).toBeDefined();
  });

  it("is false once taken, past the age limit, before its stamp, and with no slot", () => {
    withWindow({ at: 1_000, p: answer(1_100) });
    expect(earlyNowPlayingWaiting(1_000 + NP_EARLY_MAX_AGE_MS + 1)).toBe(false);
    expect(earlyNowPlayingWaiting(999)).toBe(false);
    void takeEarlyNowPlaying(1_500);
    expect(earlyNowPlayingWaiting(1_500)).toBe(false);
    withWindow(undefined);
    expect(earlyNowPlayingWaiting(1_000)).toBe(false);
  });
});
