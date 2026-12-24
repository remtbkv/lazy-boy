// Lane 72734, item 1 (final review of lanes 72721/72728): only the walk had a deadline. After it
// stopped, the volume restore, the pause and the playlist write ran on the patient client, which
// waits out a shared cooldown of up to 2 min and retries a 429 up to 12 times, so a rate limit
// carried the action past Vercel's 300-s limit and the function was killed with nothing saved. The
// whole action now has one deadline (service.ts SAVE_QUEUE_DEADLINE_MS, HttpClient.setDeadline).
//
// Real Service -> Resources -> HttpClient over a scripted player behind a stubbed fetch (never a
// real device). From `limitFrom` to `limitTo` ms after the start every request answers 429 with
// Retry-After `retryAfter`.
//  - a rate limit that never ends: the action settles before 300 s (it ran on for many minutes);
//  - (control) one that ends before the deadline: every walked song is saved, the volume back.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/server", () => ({ after: () => {} }));

import { Service } from "@/lib/spotify/service";

const uri = (id: string) => `spotify:track:${id}`;

function scriptedPlayer(current: string, queue: string[], limit: { from: number; to: number; retryAfter: number }) {
  const t0 = Date.now();
  const p = {
    playing: current as string | null,
    startedAt: t0 - 42_000,
    queue: [...queue],
    volume: 50,
    created: [] as { id: string; uris: string[] }[],
    limited: 0,
  };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace("/v1", "");
    const at = Date.now() - t0;
    if (at >= limit.from && at < limit.to) {
      p.limited++;
      return Response.json(
        { error: { status: 429, message: "API rate limit exceeded" } },
        { status: 429, headers: { "Retry-After": String(limit.retryAfter) } },
      );
    }
    if (method === "GET" && path === "/me/player") {
      if (!p.playing) return new Response(null, { status: 204 });
      const id = p.playing.split(":")[2];
      return Response.json({
        is_playing: true,
        progress_ms: Date.now() - p.startedAt,
        repeat_state: "off",
        item: { id, uri: p.playing, type: "track" },
        device: { volume_percent: p.volume },
      });
    }
    if (method === "PUT" && path === "/me/player/volume") {
      p.volume = Number(url.searchParams.get("volume_percent"));
      return new Response(null, { status: 204 });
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
    if (method === "POST" && path === "/me/playlists") {
      const id = `pl${p.created.length + 1}`;
      p.created.push({ id, uris: [] });
      return Response.json({ id, name: "n" }, { status: 201 });
    }
    if (method === "POST" && path.endsWith("/items")) {
      const id = path.split("/")[2];
      const body = JSON.parse(String(init?.body ?? "{}")) as { uris: string[] };
      p.created.find((c) => c.id === id)?.uris.push(...body.uris);
      return Response.json({ snapshot_id: "s" }, { status: 201 });
    }
    return new Response("unscripted", { status: 500 });
  });
  return p;
}

describe("72734-1: Save queue has one deadline (scripted fetch)", () => {
  // client.ts's shared cooldown is module state: each test's fake clock starts an hour past the last.
  let clock = Date.now();
  beforeEach(() => vi.useFakeTimers({ now: clock + 3_600_000 }));
  afterEach(() => {
    clock = Date.now();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("a rate limit that never ends: the action settles before Vercel's 300 s", async () => {
    const queue = Array.from({ length: 100 }, (_, i) => uri(`q${i}`));
    const p = scriptedPlayer(uri("cur"), queue, { from: 60_000, to: Infinity, retryAfter: 100 });
    const t0 = Date.now();
    let settledAt = 0;
    let outcome = "";
    void new Service(async () => "t")
      .saveQueue()
      .then(
        (r) => (outcome = `saved ${r.count}`),
        (e) => (outcome = `failed: ${e instanceof Error ? e.message : String(e)}`),
      )
      .finally(() => (settledAt = Date.now()));
    await vi.advanceTimersByTimeAsync(300_000);
    console.log(`[72734-1] settled=${settledAt ? settledAt - t0 : "no"} ms outcome="${outcome}" 429s=${p.limited}`);
    expect(settledAt).toBeGreaterThan(0);
    expect(settledAt - t0).toBeLessThan(SAFE_MS);
    expect(outcome).toMatch(/^failed: .*(429|rate-limit)/);
  });

  it("(control) a rate limit that ends before the deadline: the songs walked are saved, volume back", async () => {
    const queue = Array.from({ length: 100 }, (_, i) => uri(`q${i}`));
    const p = scriptedPlayer(uri("cur"), queue, { from: 60_000, to: 200_000, retryAfter: 30 });
    const t0 = Date.now();
    let settledAt = 0;
    const out = new Service(async () => "t").saveQueue().finally(() => (settledAt = Date.now()));
    out.catch(() => {});
    await vi.advanceTimersByTimeAsync(300_000);
    const r = await out;
    expect(settledAt - t0).toBeLessThan(SAFE_MS);
    expect(r.partial).toBe(true);
    expect(r.count).toBeGreaterThan(0);
    expect(p.created).toHaveLength(1);
    expect(p.created[0].uris).toEqual(queue.slice(0, r.count));
    expect(p.volume).toBe(50);
  });
});

// The deadline, 270 s, plus the slack a send in flight may take (a 10-s fetch timeout ends at it).
const SAFE_MS = 280_000;
