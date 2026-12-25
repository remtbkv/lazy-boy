// Lane 71752, finding 71740 A9: Save queue named its playlist on the server with the runtime's
// zone (UTC on Vercel), so a friend in Tokyo saving at 12:25 PM got "Saved queue — …, 3:25 AM".
// Now saveQueueAction reads the zone the user's browser published (meta user_tz) and
// Service.saveQueue names the playlist in it.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Service } from "@/lib/spotify/service";
import { copy } from "./copy-text";

const uri = (id: string) => `spotify:track:${id}`;
const track = (u: string) => ({ id: u.split(":")[2], uri: u, name: u });

/** The scripted player of tests/save-queue.test.ts: one queued song, then the sentinel pair. */
function player() {
  const named: string[] = [];
  const current = uri("cur");
  const p = { playing: current as string | null, queue: [uri("x")] as string[] };
  const svc = new Service(async () => "t");
  let reads = 0;
  Object.assign(svc.resources, {
    // Land 71758: the walk reads every step through playbackState (7909-1); the first read is the start state.
    playbackState: async () => {
      if (reads++ === 0) return { isPlaying: true, progressMs: 1_000, trackId: "cur", trackUri: current, volumePercent: 50 };
      return p.playing
        ? { isPlaying: true, progressMs: 0, trackId: p.playing.split(":")[2], trackUri: p.playing, volumePercent: 0 }
        : null;
    },
    resumePlayback: async () => {},
    setVolume: async () => {},
    addToQueue: async (u: string) => void p.queue.push(u),
    nextTrack: async () => {
      p.playing = p.queue.shift() ?? null;
    },
    currentlyPlaying: async () => (p.playing ? { track: track(p.playing) } : null),
    seek: async () => {},
  });
  // Lane 71758: converge/final writes the playlist and restores the volume on the patient client
  // (findings 7898-1, 7909-2).
  Object.assign(svc.patientResources, {
    setVolume: async () => {},
    createPlaylist: async (name: string) => {
      named.push(name);
      return { id: "pl1", name };
    },
    addItems: async () => {},
  });
  return { svc, named };
}

async function save(zone?: string | null) {
  const { svc, named } = player();
  const out = zone === undefined ? svc.saveQueue() : svc.saveQueue(zone);
  await vi.runAllTimersAsync();
  const r = await out;
  expect(named).toEqual([r.name]);
  return r.name;
}

describe("Save queue's playlist name (71740 A9)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-19T03:25:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("is in the user's stored zone", async () => {
    expect(await save("Asia/Tokyo")).toBe(copy("ER39", { time: "Dec 19, 2026, 12:25 PM" }));
    expect(await save("America/New_York")).toBe(copy("ER39", { time: "Dec 18, 2026, 10:25 PM" }));
  });

  it("without a stored zone, the runtime's, as before", async () => {
    const runtime = new Date("2026-12-19T03:25:00Z").toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
    expect(await save(null)).toBe(copy("ER39", { time: runtime }));
    expect(await save()).toBe(copy("ER39", { time: runtime }));
  });

  it("saveQueueAction passes the store's user_tz", () => {
    // actions.ts imports auth.ts, which this suite cannot load; the wiring is pinned in the source.
    const src = readFileSync(path.join(__dirname, "../src/app/(app)/actions.ts"), "utf8");
    const body = src.slice(src.indexOf("export async function saveQueueAction"));
    // Lane 72734: the stray pairs are read between the two, and the walk's options follow the zone.
    expect(body.slice(0, 2400)).toMatch(/const zone = await store\.getUserTz\(\)\.catch\(\(\) => null\);[\s\S]{0,300}?const r = await spotifyClient\(.*\)\.saveQueue\(zone[,)]/);
  });
});
