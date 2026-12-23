// Lane 71790, finding 71785-5: every step of the Save queue walk after the first waits until the
// player reports another song (advance()), because Spotify's state lags a skip and a device can drop
// one. The first step took whatever the first read said. A read that still showed the song that was
// playing saved it as the first entry and skipped the first queued song unread; a dropped first skip
// saved it too. The first read now waits the same way, telling the song that was playing (at or past
// where it was) from a queued copy of it (restarted). Known answers (scripted player, the walk
// started at 42 s into "cur"):
// - queue [x, y], one stale read after the first skip: saved [x, y];
// - queue [x, y], the device drops the first skip: saved [x, y];
// - queue [cur, y] (the playing song queued again): saved [cur, y];
// - queue [x, y], no lag: saved [x, y].
// Global fetch throws, so a call this file did not script never reaches Spotify.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Service } from "@/lib/spotify/service";

const uri = (id: string) => `spotify:track:${id}`;
const track = (u: string) => ({ id: u.split(":")[2], uri: u, name: u });

type Opts = { staleReadsAfterFirstSkip?: number; dropFirstSkip?: boolean };

function scriptedPlayer(current: string, queue: string[], context: string[], opts: Opts = {}) {
  const p = {
    playing: current as string | null,
    progress: 42_000,
    shown: { uri: current as string | null, progress: 42_000 },
    stale: 0,
    nexts: 0,
    queue: [...queue],
    context: [...context],
    saved: [] as string[],
  };
  const svc = new Service(async () => "t");
  // Land 71758: converge's walk reads each step through playbackState (finding 7909-1), so the first read is the
  // start state and every later one what /me/player reports (below).
  let reads = 0;
  const fakes = {
    playbackState: async () => {
      if (reads++ === 0) {
        return { isPlaying: true, progressMs: 42_000, trackId: current.split(":")[2], trackUri: current, volumePercent: 50 };
      }
      const t = await fakes.currentlyPlaying();
      return t ? { isPlaying: true, progressMs: t.progressMs, trackId: t.track.id, trackUri: t.track.uri, volumePercent: 0 } : null;
    },
    resumePlayback: async () => {},
    setVolume: async () => {},
    addToQueue: async (u: string) => {
      p.queue.push(u);
    },
    nextTrack: async () => {
      p.nexts++;
      if (p.nexts === 1 && opts.dropFirstSkip) return;
      p.playing = p.queue.shift() ?? p.context.shift() ?? null;
      p.progress = 0;
      if (p.nexts === 1 && opts.staleReadsAfterFirstSkip) p.stale = opts.staleReadsAfterFirstSkip;
    },
    // What /me/player reports: the last state shown while a stale read is owed, else the device's.
    currentlyPlaying: async () => {
      if (p.stale > 0) p.stale--;
      else p.shown = { uri: p.playing, progress: p.progress };
      return p.shown.uri ? { track: track(p.shown.uri), progressMs: p.shown.progress } : null;
    },
    seek: async () => {},
    createPlaylist: async (name: string) => ({ id: "pl1", name }),
    addItems: async (_id: string, uris: string[]) => {
      p.saved.push(...uris);
    },
    playlist: async () => ({ trackCount: p.saved.length }),
  };
  // The playlist write runs on the patient client (finding 7898-1), the walk on the fast one.
  Object.assign(svc.resources, fakes);
  Object.assign(svc.patientResources, fakes);
  return { svc, p };
}

async function run(svc: Service) {
  const out = svc.saveQueue();
  await vi.runAllTimersAsync();
  return out;
}

describe("71785-5: the walk's first read is checked for a change", () => {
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

  it("one stale read after the first skip: [x, y]", async () => {
    const { svc, p } = scriptedPlayer(uri("cur"), [uri("x"), uri("y")], [uri("z1")], { staleReadsAfterFirstSkip: 1 });
    await run(svc);
    expect(p.saved).toEqual([uri("x"), uri("y")]);
  });

  it("the device drops the first skip: [x, y]", async () => {
    const { svc, p } = scriptedPlayer(uri("cur"), [uri("x"), uri("y")], [uri("z1")], { dropFirstSkip: true });
    await run(svc);
    expect(p.saved).toEqual([uri("x"), uri("y")]);
  });

  it("the playing song queued again first: its copy is kept, [cur, y]", async () => {
    const { svc, p } = scriptedPlayer(uri("cur"), [uri("cur"), uri("y")], [uri("z1")]);
    await run(svc);
    expect(p.saved).toEqual([uri("cur"), uri("y")]);
  });

  it("no lag: [x, y]", async () => {
    const { svc, p } = scriptedPlayer(uri("cur"), [uri("x"), uri("y")], [uri("z1")]);
    await run(svc);
    expect(p.saved).toEqual([uri("x"), uri("y")]);
  });
});
