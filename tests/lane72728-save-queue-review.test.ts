// Review of lane 72721 (Dec 23, 2026), items 1-3, on a scripted Spotify player only (never a real
// device). The player keeps a queue and a context, restarts each item at 0 on a skip and moves its
// position with the (fake) clock while playing, as /me/player reports it.
//  1. the walk stops at its time budget: a queue whose walk takes ~400 s answers a partial save
//     well inside Vercel's 300-s limit, with the volume restored;
//  2. a patient pause that waits out a cooldown does not keep the device muted;
//  3. a buffering song (position stuck near 0) whose skip the device drops is saved once.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Service } from "@/lib/spotify/service";

const uri = (id: string) => `spotify:track:${id}`;
const episode = (id: string) => `spotify:episode:${id}`;
const START_MS = 42_000;

type Opts = {
  paused?: boolean;
  dropSkips?: number[];
  readMs?: number; // each /me/player read takes this long
  buffering?: string[]; // these items' position stays at 100 ms while they play
  fastPauseFails?: boolean;
  patientPauseHangs?: boolean;
};

function scriptedPlayer(current: string, queue: string[], context: string[], opts: Opts = {}) {
  const p = {
    playing: current as string | null,
    isPlaying: !opts.paused,
    startedAt: Date.now() - START_MS,
    pausedAt: opts.paused ? START_MS : 0,
    queue: [...queue],
    context: [...context],
    nexts: 0,
    volume: 50,
    saved: [] as string[],
  };
  const progress = () => {
    if (p.playing && opts.buffering?.includes(p.playing)) return 100;
    return p.isPlaying ? Date.now() - p.startedAt : p.pausedAt;
  };
  const svc = new Service(async () => "t");
  const pause = async () => {
    if (p.isPlaying) p.pausedAt = progress();
    p.isPlaying = false;
  };
  const player = {
    playbackState: async () => {
      if (opts.readMs) await new Promise((r) => setTimeout(r, opts.readMs));
      return p.playing
        ? {
            isPlaying: p.isPlaying,
            progressMs: progress(),
            trackId: p.playing.split(":")[2],
            trackUri: p.playing,
            volumePercent: p.volume,
            repeatState: "off",
          }
        : null;
    },
    resumePlayback: async () => {
      if (!p.isPlaying) p.startedAt = Date.now() - p.pausedAt;
      p.isPlaying = true;
    },
    pausePlayback: async () => {
      if (opts.fastPauseFails) throw new Error("fast client: cooldown over 5 s");
      await pause();
    },
    setVolume: async (v: number) => {
      p.volume = v;
    },
    addToQueue: async (u: string) => {
      p.queue.push(u);
    },
    nextTrack: async () => {
      p.nexts++;
      if (opts.dropSkips?.includes(p.nexts)) return;
      p.playing = p.queue.shift() ?? p.context.shift() ?? null;
      p.startedAt = Date.now();
      p.pausedAt = 0;
    },
    seek: async (ms: number) => {
      p.startedAt = Date.now() - ms;
      p.pausedAt = ms;
    },
  };
  Object.assign(svc.resources, player);
  Object.assign(svc.patientResources, player, {
    // The patient client waits out the shared cooldown (up to 2 min), here for good.
    pausePlayback: opts.patientPauseHangs ? () => new Promise<void>(() => {}) : pause,
    createPlaylist: async (name: string) => ({ id: "pl1", name }),
    addItems: async (_id: string, uris: string[]) => {
      p.saved.push(...uris);
    },
    playlist: async () => ({ trackCount: p.saved.length }),
  });
  return { svc, p };
}

describe("review of 72721: Save queue's walk (scripted player)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("item 1: a walk that would take ~400 s stops at its budget and saves what it read", async () => {
    const C = uri("cur");
    const songs = Array.from({ length: 100 }, (_, i) => uri(`s${i}`));
    const eps = Array.from({ length: 100 }, (_, i) => episode(`e${i}`));
    // Episodes first: they count toward the step limit only, so all 200 items are walked.
    const { svc, p } = scriptedPlayer(C, [...eps, ...songs], [uri("z1")], { readMs: 500 });
    const t0 = Date.now();
    let doneAt = 0;
    const out = svc.saveQueue().then((r) => {
      doneAt = Date.now();
      return r;
    });
    await vi.runAllTimersAsync();
    const r = await out;
    expect(doneAt - t0).toBeLessThan(250_000);
    expect(r.partial).toBe(true);
    expect(r.count).toBeGreaterThan(0);
    expect(p.saved).toEqual(songs.slice(0, r.count));
    expect(p.volume).toBe(50);
  });

  it("item 2: a patient pause stuck in a cooldown does not leave the device muted", async () => {
    const C = uri("cur");
    const { svc, p } = scriptedPlayer(C, [uri("x"), uri("y")], [uri("z1")], {
      paused: true,
      fastPauseFails: true,
      patientPauseHangs: true,
    });
    void svc.saveQueue();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(p.volume).toBe(50);
  });

  it("(control) item 2: a walk started paused ends paused, volume back", async () => {
    const C = uri("cur");
    const { svc, p } = scriptedPlayer(C, [uri("x")], [uri("z1")], { paused: true });
    const out = svc.saveQueue();
    await vi.runAllTimersAsync();
    await out;
    expect(p.isPlaying).toBe(false);
    expect(p.volume).toBe(50);
  });

  it("item 3: a buffering song whose skip is dropped is saved once", async () => {
    const C = uri("cur");
    // Skip 1 lands on x; skip 2 (off x) is dropped while x is stuck at 100 ms.
    const { svc, p } = scriptedPlayer(C, [uri("x"), uri("y")], [uri("z1")], { dropSkips: [2], buffering: [uri("x")] });
    const out = svc.saveQueue();
    await vi.runAllTimersAsync();
    await out;
    expect(p.saved).toEqual([uri("x"), uri("y")]);
    expect(p.playing).toBe(C);
  });

  it("(control) item 3: a playing song queued twice is still saved twice", async () => {
    const C = uri("cur");
    const { svc, p } = scriptedPlayer(C, [uri("x"), uri("x"), uri("y")], [uri("z1")]);
    const out = svc.saveQueue();
    await vi.runAllTimersAsync();
    await out;
    expect(p.saved).toEqual([uri("x"), uri("x"), uri("y")]);
  });
});
