// Lane 72736, item 1 (review 72735's blocker): the restore ran under the walk's deadline (the
// action's deadline - 20 s), so a 429 late in the walk made the patient setVolume and pause refuse
// their cooldown wait: the device stayed at volume 0, and a device found paused stayed playing,
// while the playlist write after them waited the same cooldown out. The restore now has until
// SAVE_QUEUE_RESTORE_PAST_MS past the action's deadline, still inside Vercel's 300 s.
//
// Real Service -> Resources -> HttpClient over a scripted player behind a stubbed fetch (never a
// real device), started on a paused device. From `from` to `to` ms after the start every request
// answers 429 with Retry-After `retryAfter`.
//  - Retry-After 60 at 190 s (review 72735's case, on a paused device): volume and pause come back;
//  - the restore's own sends meet 429s until 275 s, past the write's deadline: the volume and the
//    pause still come back, and the answer arrives before 300 s.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/server", () => ({ after: () => {} }));

import { Service } from "@/lib/spotify/service";

const uri = (id: string) => `spotify:track:${id}`;

function scriptedPlayer(current: string, queue: string[], limit: { from: number; to: number; retryAfter: number }) {
  const t0 = Date.now();
  const p = {
    playing: current as string | null,
    isPlaying: false,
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
        is_playing: p.isPlaying,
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
    if (method === "PUT" && path === "/me/player/play") {
      p.isPlaying = true;
      return new Response(null, { status: 204 });
    }
    if (method === "PUT" && path === "/me/player/pause") {
      p.isPlaying = false;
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

async function runSave(p: ReturnType<typeof scriptedPlayer>, tag: string) {
  const t0 = Date.now();
  let settledAt = 0;
  let outcome = "";
  void new Service(async () => "t")
    .saveQueue()
    .then(
      (r) => (outcome = `saved ${r.count}${r.partial ? " partial" : ""}`),
      (e) => (outcome = `failed: ${e instanceof Error ? e.message : String(e)}`),
    )
    .finally(() => (settledAt = Date.now()));
  await vi.advanceTimersByTimeAsync(300_000);
  console.log(
    `[${tag}] settled=${settledAt ? settledAt - t0 : "no"} ms outcome="${outcome}" volume=${p.volume} playing=${p.isPlaying} 429s=${p.limited} saved=${p.created[0]?.uris.length}`,
  );
  return { settled: settledAt ? settledAt - t0 : null, outcome };
}

describe("72736-1: Save queue's restore outlasts the walk's deadline (scripted fetch, paused device)", () => {
  // client.ts's shared cooldown is module state: each test's fake clock starts an hour past the last.
  let clock = Date.now();
  beforeEach(() => vi.useFakeTimers({ now: clock + 3_600_000 }));
  afterEach(() => {
    clock = Date.now();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // Songs and episodes alternate, so the walk is still running near its 200-s end.
  const queue = Array.from({ length: 100 }, (_, i) => [uri(`q${i}`), `spotify:episode:e${i}`]).flat();

  it("Retry-After 60 at 190 s: the volume and the pause come back, and the songs are saved", async () => {
    const p = scriptedPlayer(uri("cur"), queue, { from: 190_000, to: 191_000, retryAfter: 60 });
    const { settled, outcome } = await runSave(p, "72736-1a");
    expect(settled).not.toBeNull();
    expect(settled!).toBeLessThan(300_000);
    expect(p.volume).toBe(50);
    expect(p.isPlaying).toBe(false);
    expect(outcome).toMatch(/^saved \d+ partial$/);
  });

  it("the restore meets 429s until 275 s: the playback comes back, the answer before 300 s", async () => {
    // Retry-After 20 from 198 s: the walk stops on its first 429, and the restore's sends at about
    // 219, 239, 260 s are refused again; its send at about 280 s, past the write's 270-s deadline,
    // lands. The write is then out of time and the save fails: the restore comes first.
    const p = scriptedPlayer(uri("cur"), queue, { from: 198_000, to: 275_000, retryAfter: 20 });
    const { settled, outcome } = await runSave(p, "72736-1b");
    expect(settled).not.toBeNull();
    expect(settled!).toBeLessThan(300_000);
    expect(p.volume).toBe(50);
    expect(p.isPlaying).toBe(false);
    expect(outcome).toMatch(/^failed: /);
  });
});
