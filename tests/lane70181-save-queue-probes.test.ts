// Lane 70181 (findings 70125-6 and 70125-7, ported from lane 70125's saveQueue probes). Each case
// pins a rule the walk's own comments or FEATURES.md section 5 state, which a one-line mutant broke
// while every Save-queue test passed: the no-current-item half of the device guard, the 1.5 s
// nudge of a skip the device dropped, and the 15 s stall deadline. Scripted player in
// tests/save-queue.test.ts's style (Service with its Resources stubbed); zero network, no store.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Service } from "@/lib/spotify/service";
import { copy } from "./copy-text";

const uri = (id: string) => `spotify:track:${id}`;

type Opts = { trackUri?: string | null; dropNext?: (n: number) => boolean; repeatOne?: boolean };

function scriptedPlayer(current: string | null, queue: string[], context: string[], o: Opts = {}) {
  const p = {
    playing: current,
    queue: [...queue],
    context: [...context],
    seeks: [] as { uri: string | null; ms: number }[],
    volume: 50,
    saved: [] as string[],
    nexts: 0,
    queued: [] as string[],
  };
  const svc = new Service(async () => "t");
  Object.assign(svc.resources, {
    playbackState: async () =>
      p.playing
        ? {
            isPlaying: true,
            progressMs: 42_000,
            trackId: o.trackUri === null ? null : p.playing.split(":")[2],
            trackUri: o.trackUri === null ? null : p.playing,
            volumePercent: 50,
          }
        : null,
    resumePlayback: async () => {},
    setVolume: async (v: number) => {
      p.volume = v;
    },
    addToQueue: async (u: string) => {
      p.queued.push(u);
      p.queue.push(u);
    },
    nextTrack: async () => {
      p.nexts++;
      if (o.repeatOne) return; // the device replays the same song
      if (o.dropNext?.(p.nexts)) return; // a skip the device did not take
      p.playing = p.queue.shift() ?? p.context.shift() ?? null;
    },
    seek: async (ms: number) => {
      p.seeks.push({ uri: p.playing, ms });
    },
  });
  Object.assign(svc.patientResources, {
    setVolume: async (v: number) => {
      p.volume = v;
    },
    createPlaylist: async (name: string) => ({ id: "pl1", name }),
    addItems: async (_id: string, uris: string[]) => {
      p.saved.push(...uris);
    },
  });
  return { svc, p };
}

function settle<T>(pr: Promise<T>) {
  const state = { settled: false, value: undefined as T | undefined, error: undefined as unknown };
  const done = pr.then(
    (v) => {
      state.settled = true;
      state.value = v;
    },
    (e) => {
      state.settled = true;
      state.error = e;
    },
  );
  return { state, done };
}

describe("lane 70181 saveQueue probes", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("a device reporting no current item is 'No active device', and nothing is queued (70125-6)", async () => {
    // /me/player can answer a device with `item: null` (resources.ts playbackState maps it to a
    // null trackUri); without the guard the walk mutes and queues the literal uri "null".
    const { svc, p } = scriptedPlayer(uri("cur"), [uri("x")], [], { trackUri: null });
    const t = settle(svc.saveQueue());
    await vi.runAllTimersAsync();
    await t.done;
    expect(String((t.state.error as Error)?.message)).toBe(copy("ER37"));
    expect(p.queued).toEqual([]);
    expect(p.volume).toBe(50);
  });

  it("control: no device at all is 'No active device', and nothing is queued", async () => {
    const { svc, p } = scriptedPlayer(null, [uri("x")], []);
    const t = settle(svc.saveQueue());
    await vi.runAllTimersAsync();
    await t.done;
    expect(String((t.state.error as Error)?.message)).toBe(copy("ER37"));
    expect(p.queued).toEqual([]);
  });

  it("a skip the device did not take is nudged after 1.5 s, and the whole queue is saved (70125-7)", async () => {
    // "Wait for the track to actually change; nudge again if it stalls." Skip 2 (the one off x) is
    // dropped by the device; the nudge moves it on to y. The walk keeps the device muted, so each
    // dropped skip costs its 1.5 s, not the 15 s stall deadline (which would also nudge, just late).
    const { svc, p } = scriptedPlayer(uri("cur"), [uri("x"), uri("y")], [uri("z1")], { dropNext: (n) => n === 2 });
    const t = settle(svc.saveQueue());
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.state.settled).toBe(true);
    await t.done;
    expect(t.state.error).toBeUndefined();
    expect(p.saved).toEqual([uri("x"), uri("y")]);
    expect(p.playing).toBe(uri("cur"));
  });

  it("a device on repeat-one ends the walk within the 15 s deadline (70125-7)", async () => {
    // "15s of no movement = the walk is stuck; bail with what's collected"; the walk keeps the
    // device muted and calls Spotify every 150 ms until then.
    const { svc, p } = scriptedPlayer(uri("cur"), [uri("x")], [], { repeatOne: true });
    const t = settle(svc.saveQueue());
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.state.settled).toBe(true);
    await t.done;
    expect(p.volume).toBe(50);
  });
});
