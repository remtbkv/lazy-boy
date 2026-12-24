// Lane 71790, finding 71785-2: after the walk, the playlist is the only copy of the queued songs
// (the walk skipped the device past them). HttpClient hands back a 5xx at once and never re-sends
// a POST, so one 502 on the create or on an add lost the walked songs. Known answers:
// - the create answers 502 once: all 5 walked songs saved, in one playlist;
// - the second add of a 105-song queue answers 502 and did not land: all 105 saved, in order;
// - an add that landed but answered 502 (the playlist's total says so): not sent again;
// - a dropped connection (fetch throws) on an add: sent again;
// - a 400 is not a passing failure: not sent again, the action fails.
// Harness: tests/save-queue.test.ts's scripted player. Global fetch throws, so a call this file
// did not script never reaches Spotify.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Service } from "@/lib/spotify/service";
import { SpotifyError } from "@/lib/spotify/client";

const uri = (id: string) => `spotify:track:${id}`;
const track = (u: string) => ({ id: u.split(":")[2], uri: u, name: u });

type Fail = { createFails?: number; addFailsAt?: number; addLandsAnyway?: boolean; addError?: unknown };

function scriptedPlayer(current: string, queue: string[], fail: Fail) {
  const p = {
    playing: current as string | null,
    queue: [...queue],
    saved: [] as string[],
    creates: 0,
    adds: 0,
    addSends: [] as number[],
  };
  const svc = new Service(async () => "t");
  let reads = 0;
  // Each item's position moves with the (fake) clock from its skip, as a playing device reports it:
  // the walk confirms a song played past its dwell before the next skip (review of lane 72721, item 3).
  let startedAt = Date.now();
  const fakes = {
    // Land 71758: the walk reads every step through playbackState (7909-1); the first read is the start state.
    playbackState: async () => {
      if (reads++ === 0) return {
      isPlaying: true,
      progressMs: 42_000,
      trackId: current.split(":")[2],
      trackUri: current,
      volumePercent: 50,
    };
      return p.playing
        ? { isPlaying: true, progressMs: Date.now() - startedAt, trackId: p.playing.split(":")[2], trackUri: p.playing, volumePercent: 0 }
        : null;
    },
    resumePlayback: async () => {},
    setVolume: async () => {},
    addToQueue: async (u: string) => {
      p.queue.push(u);
    },
    nextTrack: async () => {
      p.playing = p.queue.shift() ?? null;
      startedAt = Date.now();
    },
    currentlyPlaying: async () => (p.playing ? { track: track(p.playing), progressMs: 0 } : null),
    seek: async () => {},
    createPlaylist: async (name: string) => {
      p.creates++;
      if (p.creates <= (fail.createFails ?? 0)) throw new SpotifyError(502, "Bad gateway.");
      return { id: "pl1", name };
    },
    // One call per POST: the service sends Resources.addItems one batch of at most 100 at a time.
    addItems: async (_id: string, uris: string[]) => {
      p.adds++;
      p.addSends.push(uris.length);
      if (p.adds === fail.addFailsAt) {
        if (fail.addLandsAnyway) p.saved.push(...uris);
        throw fail.addError ?? new SpotifyError(502, "Bad gateway.");
      }
      p.saved.push(...uris);
    },
    playlist: async () => ({ trackCount: p.saved.length }),
  };
  // The playlist write and the volume restore run on the patient client (findings 7898-1, 7909-2).
  Object.assign(svc.resources, fakes);
  Object.assign(svc.patientResources, fakes);
  return { svc, p };
}

async function run(svc: Service) {
  const out = svc.saveQueue().then(
    (v) => ({ ok: true as const, v }),
    (e: unknown) => ({ ok: false as const, e }),
  );
  await vi.runAllTimersAsync();
  return out;
}

describe("71785-2: Save queue's playlist write survives one passing failure", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      throw new Error(`unscripted fetch ${String(input)}`);
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("a 502 on the create: all 5 walked songs are saved", async () => {
    const q = ["q1", "q2", "q3", "q4", "q5"].map(uri);
    const { svc, p } = scriptedPlayer(uri("cur"), q, { createFails: 1 });
    const r = await run(svc);
    expect(r.ok).toBe(true);
    expect(p.creates).toBe(2);
    expect(p.saved).toEqual(q);
  });

  it("a 502 on the second add of 105 songs, not applied: all 105 saved in order", async () => {
    const q = Array.from({ length: 105 }, (_, i) => uri(`q${i}`));
    const { svc, p } = scriptedPlayer(uri("cur"), q, { addFailsAt: 2 });
    const r = await run(svc);
    expect(r.ok).toBe(true);
    expect(p.saved).toEqual(q);
    expect(p.addSends).toEqual([100, 5, 5]);
  });

  it("an add that landed but answered 502 is not sent again", async () => {
    const q = Array.from({ length: 105 }, (_, i) => uri(`q${i}`));
    const { svc, p } = scriptedPlayer(uri("cur"), q, { addFailsAt: 2, addLandsAnyway: true });
    const r = await run(svc);
    expect(r.ok).toBe(true);
    expect(p.saved).toEqual(q);
    expect(p.addSends).toEqual([100, 5]);
  });

  it("a dropped connection on the first add: sent again", async () => {
    const q = ["q1", "q2"].map(uri);
    const { svc, p } = scriptedPlayer(uri("cur"), q, { addFailsAt: 1, addError: new TypeError("fetch failed") });
    const r = await run(svc);
    expect(r.ok).toBe(true);
    expect(p.saved).toEqual(q);
  });

  it("a 400 on an add is not sent again", async () => {
    const q = ["q1", "q2"].map(uri);
    const { svc, p } = scriptedPlayer(uri("cur"), q, { addFailsAt: 1, addError: new SpotifyError(400, "Bad request") });
    const r = await run(svc);
    expect(r.ok).toBe(false);
    expect(p.addSends).toEqual([2]);
  });
});
