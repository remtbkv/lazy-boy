// Lane 72736, item 2 (review 72735's nit, service.ts stray check): a walk that ran out of time while
// its end-marker sentinel played recorded its re-queued song as a stray. The next run starts on the
// sentinel, so that song is the first item it walks, and the stray check ran only after a walked
// sentinel: the song was saved as a real one. A run started on the sentinel now checks its first
// item as one after a walked sentinel.
//
// On a scripted Spotify player only (never a real device), the lane 72734 walk harness.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Service } from "@/lib/spotify/service";

const uri = (id: string) => `spotify:track:${id}`;
const SENTINEL = uri("6sVK7RXMHRGxAefiqEGEbP");

type Opts = { slowSentinelMs?: number }; // a /me/player read while the sentinel plays takes this long

function scriptedPlayer(current: string, queue: string[], context: string[], opts: Opts = {}) {
  const p = {
    playing: current as string | null,
    startedAt: Date.now() - 42_000,
    queue: [...queue],
    context: [...context],
    volume: 50,
    saved: [] as string[],
    playlists: 0,
  };
  const svc = new Service(async () => "t");
  const player = {
    playbackState: async () => {
      if (opts.slowSentinelMs && p.playing === SENTINEL) await new Promise((r) => setTimeout(r, opts.slowSentinelMs));
      return p.playing
        ? {
            isPlaying: true,
            progressMs: Date.now() - p.startedAt,
            trackId: p.playing.split(":")[2],
            trackUri: p.playing,
            volumePercent: p.volume,
            repeatState: "off",
          }
        : null;
    },
    resumePlayback: async () => {},
    pausePlayback: async () => {},
    setVolume: async (v: number) => {
      p.volume = v;
    },
    addToQueue: async (u: string) => {
      p.queue.push(u);
    },
    nextTrack: async () => {
      p.playing = p.queue.shift() ?? p.context.shift() ?? null;
      p.startedAt = Date.now();
    },
    seek: async (ms: number) => {
      p.startedAt = Date.now() - ms;
    },
  };
  Object.assign(svc.resources, player);
  Object.assign(svc.patientResources, player, {
    createPlaylist: async (name: string) => {
      p.saved = [];
      p.playlists++;
      return { id: `pl${p.playlists}`, name };
    },
    addItems: async (_id: string, uris: string[]) => {
      p.saved.push(...uris);
    },
    playlist: async () => ({ trackCount: p.saved.length }),
  });
  return { svc, p };
}

async function run(svc: Service, strays?: string[]) {
  let left: string[] | undefined;
  const out = svc.saveQueue(null, { strays, onStrays: async (s) => void (left = s) });
  await vi.runAllTimersAsync();
  return { r: await out, left };
}

describe("72736-2: a walk stopped on its end marker (scripted player)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("the next run, started on the sentinel, does not save the stray's song", async () => {
    const C = uri("cur");
    // The read after the skip onto the end marker takes 200 s, so the walk is out of time on it.
    const opts: Opts = { slowSentinelMs: 200_000 };
    const { svc, p } = scriptedPlayer(C, [uri("a"), uri("b")], [uri("z1")], opts);
    const first = await run(svc);
    expect(first.r.partial).toBe(true);
    expect(p.saved).toEqual([uri("a"), uri("b")]);
    expect(p.playing).toBe(SENTINEL);
    expect(first.left).toEqual([C]);

    // The user queues one more song, then saves again with the sentinel still playing.
    opts.slowSentinelMs = 0;
    p.queue.push(uri("new"));
    const second = await run(svc, first.left);
    expect(p.saved).toEqual([uri("new")]);
    expect(second.r.partial).toBeUndefined();
    expect(second.left).toEqual([]);
  });

  it("(control) started on the sentinel with no stray named, the song after it is saved", async () => {
    const { svc, p } = scriptedPlayer(SENTINEL, [uri("x"), uri("y")], [uri("z1")]);
    await run(svc);
    expect(p.saved).toEqual([uri("x"), uri("y")]);
  });
});
