// Rem's call 7 A (Dec 23, 2026; 7909-3, 71016-3, 70124-8), on a scripted Spotify player only (never a
// real device). The player keeps a queue and a context, restarts each item at 0 on a skip and moves
// its position with the (fake) clock while playing, as /me/player reports it.
//  - a walk started paused leaves the device paused, back on the song at its position;
//  - every queued entry is saved, copies included: [x, x, y] saves [x, x, y], and a queued copy of
//    the end-marker song queued last is saved too;
//  - podcast episodes count toward no limit: 20 episodes then 100 songs saves all 100 songs and
//    lands back on the song that was playing;
//  - controls: a skip the device drops does not save the song twice; under repeat-one the walk tells
//    items apart by uri alone, as before.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Service } from "@/lib/spotify/service";

const SENTINEL = "spotify:track:6sVK7RXMHRGxAefiqEGEbP";
const uri = (id: string) => `spotify:track:${id}`;
const episode = (id: string) => `spotify:episode:${id}`;
const START_MS = 42_000;

type Opts = { paused?: boolean; dropSkips?: number[]; repeatState?: string };

function scriptedPlayer(current: string, queue: string[], context: string[], opts: Opts = {}) {
  const p = {
    playing: current as string | null,
    isPlaying: !opts.paused,
    startedAt: Date.now() - START_MS, // the item's position is now - startedAt while playing
    pausedAt: opts.paused ? START_MS : 0,
    queue: [...queue],
    context: [...context],
    nexts: 0,
    seeks: [] as { uri: string | null; ms: number }[],
    volume: 50,
    saved: [] as string[],
  };
  const progress = () => (p.isPlaying ? Date.now() - p.startedAt : p.pausedAt);
  const svc = new Service(async () => "t");
  const player = {
    playbackState: async () =>
      p.playing
        ? {
            isPlaying: p.isPlaying,
            progressMs: progress(),
            trackId: p.playing.split(":")[2],
            trackUri: p.playing,
            volumePercent: p.volume,
            repeatState: opts.repeatState ?? "off",
          }
        : null,
    resumePlayback: async () => {
      if (!p.isPlaying) p.startedAt = Date.now() - p.pausedAt;
      p.isPlaying = true;
    },
    pausePlayback: async () => {
      if (p.isPlaying) p.pausedAt = progress();
      p.isPlaying = false;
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
      p.seeks.push({ uri: p.playing, ms });
      p.startedAt = Date.now() - ms;
      p.pausedAt = ms;
    },
  };
  Object.assign(svc.resources, player);
  Object.assign(svc.patientResources, player, {
    createPlaylist: async (name: string) => ({ id: "pl1", name }),
    addItems: async (_id: string, uris: string[]) => {
      p.saved.push(...uris);
    },
    playlist: async () => ({ trackCount: p.saved.length }),
  });
  return { svc, p };
}

async function run(svc: Service) {
  const out = svc.saveQueue();
  await vi.runAllTimersAsync();
  return out;
}

describe("call 7: Save queue's three edge cases (scripted player)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("a walk started paused leaves the device paused, on the song at its position", async () => {
    const C = uri("cur");
    const { svc, p } = scriptedPlayer(C, [uri("x"), uri("y")], [uri("z1")], { paused: true });
    await run(svc);
    expect(p.saved).toEqual([uri("x"), uri("y")]);
    expect(p.playing).toBe(C);
    expect(p.isPlaying).toBe(false);
    expect(p.seeks).toEqual([{ uri: C, ms: START_MS }]);
    expect(p.volume).toBe(50);
  });

  it("(control) a walk started playing is still playing after", async () => {
    const C = uri("cur");
    const { svc, p } = scriptedPlayer(C, [uri("x")], [uri("z1")]);
    await run(svc);
    expect(p.isPlaying).toBe(true);
  });

  it("two copies of a song in a row are both saved, each as a copy", async () => {
    const C = uri("cur");
    const { svc, p } = scriptedPlayer(C, [uri("x"), uri("x"), uri("y"), uri("y"), uri("y")], [uri("z1")]);
    const r = await run(svc);
    expect(p.saved).toEqual([uri("x"), uri("x"), uri("y"), uri("y"), uri("y")]);
    expect(r.count).toBe(5);
    expect(p.playing).toBe(C);
    expect(p.queue).toEqual([]);
    expect(p.context).toEqual([uri("z1")]);
  });

  it("the end-marker song queued last is saved", async () => {
    const C = uri("cur");
    const { svc, p } = scriptedPlayer(C, [uri("x"), SENTINEL], [uri("z1")]);
    await run(svc);
    expect(p.saved).toEqual([uri("x"), SENTINEL]);
    expect(p.playing).toBe(C);
  });

  it("episodes do not count toward the limit: 20 episodes then 100 songs saves 100", async () => {
    const C = uri("cur");
    const songs = Array.from({ length: 100 }, (_, i) => uri(`s${i}`));
    const eps = Array.from({ length: 20 }, (_, i) => episode(`e${i}`));
    const { svc, p } = scriptedPlayer(C, [...eps, ...songs], [uri("z1")]);
    const r = await run(svc);
    expect(r.count).toBe(100);
    expect(p.saved).toEqual(songs);
    expect(p.playing).toBe(C);
    expect(p.queue).toEqual([]);
  });

  it("(control) a skip the device drops does not save the song twice", async () => {
    const C = uri("cur");
    const { svc, p } = scriptedPlayer(C, [uri("x"), uri("y")], [uri("z1")], { dropSkips: [2] });
    await run(svc);
    expect(p.saved).toEqual([uri("x"), uri("y")]);
    expect(p.playing).toBe(C);
  });

  it("(control) under repeat-one a same-song read is a stall, as before", async () => {
    const C = uri("cur");
    const { svc, p } = scriptedPlayer(C, [uri("x"), uri("y")], [uri("z1")], { repeatState: "track", dropSkips: [2] });
    await run(svc);
    expect(p.saved).toEqual([uri("x"), uri("y")]);
  });
});
