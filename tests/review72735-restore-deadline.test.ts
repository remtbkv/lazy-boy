// Review 72735 of fix/72734-savequeue: the restore runs under the walk's deadline (deadline - 20 s),
// stricter than the write's (deadline). A 429 with Retry-After 60 s late in the walk (~190 s) makes
// the patient setVolume refuse the wait (fits() fails at deadline - 20 s), so the device stays at
// volume 0, while the playlist write after it waits the same cooldown out and succeeds. On main the
// restore waited 60 s and finished at ~255 s, inside Vercel's 300 s.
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

describe("review 72735: a late 429 leaves the device muted", () => {
  let clock = Date.now();
  beforeEach(() => vi.useFakeTimers({ now: clock + 3_600_000 }));
  afterEach(() => {
    clock = Date.now();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("Retry-After 60 at 190 s: the volume comes back before the action ends", async () => {
    // Songs and episodes alternate, so the walk is still running near its 200-s end.
    const queue = Array.from({ length: 100 }, (_, i) => [uri(`q${i}`), `spotify:episode:e${i}`]).flat();
    const p = scriptedPlayer(uri("cur"), queue, { from: 190_000, to: 191_000, retryAfter: 60 });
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
    console.log(`[72735] settled=${settledAt ? settledAt - t0 : "no"} ms outcome="${outcome}" volume=${p.volume} 429s=${p.limited} created=${p.created.length} saved=${p.created[0]?.uris.length}`);
    expect(settledAt).toBeGreaterThan(0);
    expect(settledAt - t0).toBeLessThan(300_000);
    expect(p.volume).toBe(50);
  });
});
