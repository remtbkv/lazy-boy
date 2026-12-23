// Port of main's b07bd6fc (tests/telemetry-after.test.ts) to the production line, the Spotify
// client's half: an api_log write is handed to Next's after() instead of a bare `void`, which
// Vercel suspends with the response, so the row was lost. Main's test drives its own
// /api/cron/sync; production's cron route runs the tick instead, so this drives the client
// itself, with after() collecting its callbacks the way Next holds them until the response
// is out. The db and app-db writes are spies.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  logSpotifyRequest: vi.fn(async () => {}),
  getApiLogSummary: vi.fn(async () => ({ windows: [] as { seconds: number; calls: number }[] })),
}));
vi.mock("@/lib/db", () => db);
const app = vi.hoisted(() => ({ extendCooldown: vi.fn(async () => {}), countRpCall: vi.fn(async () => {}) }));
vi.mock("@/lib/app-db", () => app);

const pending = vi.hoisted(() => ({ tasks: [] as (() => unknown)[], outsideRequest: false }));
vi.mock("next/server", () => ({
  after: (task: () => unknown) => {
    // What the real after() does with no request scope (a script, a test without this mock).
    if (pending.outsideRequest) throw new Error("`after` was called outside a request scope.");
    pending.tasks.push(task);
  },
}));

/** The response has gone out: run what after() was handed. */
async function drainAfter() {
  while (pending.tasks.length) await Promise.all(pending.tasks.splice(0).map((t) => t()));
}
/** Let any write that was NOT deferred run to completion. */
const settle = () => new Promise((r) => setTimeout(r, 20));

import { HttpClient } from "@/lib/spotify/client";

beforeEach(() => {
  pending.tasks = [];
  pending.outsideRequest = false;
  db.logSpotifyRequest.mockClear();
});
afterEach(() => vi.unstubAllGlobals());

describe("the Spotify client's api_log rows run after the response (b07bd6fc)", () => {
  it("a 200's row is held by the after() queue and lands when it drains", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ id: "me" }));
    await new HttpClient("tok", false, "test").get("/me/playlists");
    await settle();
    expect(db.logSpotifyRequest).toHaveBeenCalledTimes(0);
    await drainAfter();
    expect(db.logSpotifyRequest).toHaveBeenCalledTimes(1);
    expect(db.logSpotifyRequest).toHaveBeenCalledWith(expect.objectContaining({ method: "GET", path: "/me/playlists", status: 200 }));
  });

  it("a network error's status-0 row is held too", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("fetch failed");
    });
    await expect(new HttpClient("tok", false, "test").post("/me/playlists", { name: "x" })).rejects.toThrow("fetch failed");
    await settle();
    expect(db.logSpotifyRequest).toHaveBeenCalledTimes(0);
    await drainAfter();
    expect(db.logSpotifyRequest).toHaveBeenCalledWith(expect.objectContaining({ method: "POST", status: 0 }));
  });

  it("outside a request scope the row is written at once, as before", async () => {
    pending.outsideRequest = true;
    vi.stubGlobal("fetch", async () => Response.json({ id: "me" }));
    await new HttpClient("tok", false, "test").get("/me/playlists");
    await settle();
    expect(db.logSpotifyRequest).toHaveBeenCalledTimes(1);
  });

  it("client.ts has no bare `void logSpotifyRequest` left", () => {
    const src = readFileSync(path.resolve(__dirname, "../src/lib/spotify/client.ts"), "utf8");
    expect(src).not.toMatch(/void logSpotifyRequest/);
  });
});
