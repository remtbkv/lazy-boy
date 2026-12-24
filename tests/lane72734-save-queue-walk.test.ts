// Lane 72734, items 2 and 3 (final review of lanes 72721/72728), on a scripted Spotify player only
// (never a real device): the lane 72728 player, plus skips the device applies late.
//  2. the walk's out-of-time stop came before the save of the song playing then, which was lost;
//     and the sentinel and the re-queued song stayed on the device queue, which the next Save queue
//     saved as two real songs. The song is saved now, and the next run skips the pair it is told of
//     (SaveQueueOpts.strays, kept in the store by saveQueueAction).
//  3. heldPastDwell: when a late skip had already moved the device, the dwell read saw the next
//     song, answered false, and advance skipped that song unread. The fresh read's song is the next
//     item now.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Service } from "@/lib/spotify/service";

const uri = (id: string) => `spotify:track:${id}`;
const episode = (id: string) => `spotify:episode:${id}`;
const SENTINEL = uri("6sVK7RXMHRGxAefiqEGEbP");

type Opts = {
  readMs?: number; // each /me/player read takes this long
  lateSkips?: Record<number, number>; // skip number -> ms after which the device applies it
};

function scriptedPlayer(current: string, queue: string[], context: string[], opts: Opts = {}) {
  const p = {
    playing: current as string | null,
    startedAt: Date.now() - 42_000,
    queue: [...queue],
    context: [...context],
    nexts: 0,
    volume: 50,
    saved: [] as string[],
    playlists: 0,
  };
  const svc = new Service(async () => "t");
  const move = () => {
    p.playing = p.queue.shift() ?? p.context.shift() ?? null;
    p.startedAt = Date.now();
  };
  const player = {
    playbackState: async () => {
      if (opts.readMs) await new Promise((r) => setTimeout(r, opts.readMs));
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
      p.nexts++;
      const late = opts.lateSkips?.[p.nexts];
      if (late !== undefined) setTimeout(move, late);
      else move();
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

describe("72734: Save queue's walk (scripted player)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("item 2: the song playing at the out-of-time stop is saved", async () => {
    const songs = Array.from({ length: 100 }, (_, i) => uri(`s${i}`));
    const eps = Array.from({ length: 100 }, (_, i) => episode(`e${i}`));
    const { svc, p } = scriptedPlayer(uri("cur"), [...eps, ...songs], [uri("z1")], { readMs: 500 });
    const { r } = await run(svc);
    expect(r.partial).toBe(true);
    // The device stays on the song the walk stopped on: that song is the save's last.
    expect(p.saved.at(-1)).toBe(p.playing);
    expect(p.saved).toEqual(songs.slice(0, r.count));
  });

  it("item 2: the next run skips the sentinel pair a stopped walk left queued", async () => {
    const C = uri("cur");
    const songs = Array.from({ length: 100 }, (_, i) => uri(`s${i}`));
    const eps = Array.from({ length: 100 }, (_, i) => episode(`e${i}`));
    const opts: Opts = { readMs: 500 };
    const { svc, p } = scriptedPlayer(C, [...eps, ...songs], [uri("z1")], opts);
    const first = await run(svc);
    expect(first.r.partial).toBe(true);
    expect(first.left).toEqual([C]);
    expect(p.queue.slice(-2)).toEqual([SENTINEL, C]); // the pair is still on the device

    opts.readMs = 0;
    const playingNow = p.playing!;
    const second = await run(svc, first.left);
    // Every song still queued, the pair's two left out; the walk met its own end marker.
    expect(p.saved).toEqual(songs.slice(first.r.count));
    expect(p.saved).not.toContain(C);
    expect(p.saved).not.toContain(SENTINEL);
    expect(second.r.partial).toBeUndefined();
    expect(second.left).toEqual([]);
    expect(p.playing).toBe(playingNow);
  });

  it("(control) item 2: without a stray named, a real sentinel-then-song pair is saved", async () => {
    const C = uri("cur");
    const { svc, p } = scriptedPlayer(C, [uri("x"), SENTINEL, uri("y")], [uri("z1")]);
    const { r, left } = await run(svc);
    expect(p.saved).toEqual([uri("x"), SENTINEL, uri("y")]);
    expect(r.partial).toBeUndefined();
    expect(left).toEqual([]);
  });

  it("item 3: a song a late skip already moved to is read, not skipped", async () => {
    const C = uri("cur");
    // Skip 2 (off a) lands 2.5 s late: the walk's nudge (skip 3) moves to b first, and the late
    // skip moves on to c while the dwell read of b waits.
    const { svc, p } = scriptedPlayer(C, [uri("a"), uri("b"), uri("c"), uri("d")], [uri("z1")], {
      lateSkips: { 2: 2500 },
    });
    await run(svc);
    expect(p.saved).toEqual([uri("a"), uri("b"), uri("c"), uri("d")]);
    expect(p.playing).toBe(C);
  });
});
