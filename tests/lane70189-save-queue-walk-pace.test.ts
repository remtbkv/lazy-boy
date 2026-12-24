// Lane 70189 (review of lane 70181): two lines of Save queue's walk (src/lib/spotify/service.ts)
// that survive the full suite as one-line mutants at main 6a49ed7.
//   M8: the nudge timer's reset `nudgedAt = Date.now();` (in advance()) removed: after the first
//       1.5 s of a stalled skip the walk sends a nextTrack every 150 ms instead of every 1.5 s,
//       the call storm the 15 s deadline comment (audit 2026-08-19, T2.12) describes.
//   M9: `if (!start.isPlaying) await this.resources.resumePlayback();` removed: a paused device
//       is walked without being resumed.
// Same scripted player as tests/lane70181-save-queue-probes.test.ts (Service with its Resources
// stubbed); zero network, no store. Green at main; each case red on its mutant.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Service } from "@/lib/spotify/service";

const uri = (id: string) => `spotify:track:${id}`;

function scriptedPlayer(current: string, queue: string[], o: { repeatOne?: boolean; paused?: boolean } = {}) {
  const p = { playing: current, queue: [...queue], volume: 50, saved: [] as string[], nexts: 0, resumes: 0 };
  const svc = new Service(async () => "t");
  Object.assign(svc.resources, {
    playbackState: async () => ({
      isPlaying: !o.paused || p.resumes > 0,
      progressMs: 42_000,
      trackId: p.playing.split(":")[2],
      trackUri: p.playing,
      volumePercent: 50,
    }),
    resumePlayback: async () => {
      p.resumes++;
    },
    setVolume: async (v: number) => {
      p.volume = v;
    },
    addToQueue: async (u: string) => {
      p.queue.push(u);
    },
    nextTrack: async () => {
      p.nexts++;
      if (o.repeatOne) return;
      p.playing = p.queue.shift() ?? p.playing;
    },
    seek: async () => {},
    // A walk started paused pauses on the fast client first (review of lane 72721, item 2).
    pausePlayback: async () => {},
  });
  Object.assign(svc.patientResources, {
    setVolume: async (v: number) => {
      p.volume = v;
    },
    // A walk started paused pauses again after (Rem's call 7, lane 72721).
    pausePlayback: async () => {},
    createPlaylist: async (name: string) => ({ id: "pl1", name }),
    addItems: async (_id: string, uris: string[]) => {
      p.saved.push(...uris);
    },
  });
  return { svc, p };
}

describe("lane 70189: Save queue walk pace and the paused device", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("M8: a stalled skip is nudged once per 1.5 s, not on every 150 ms poll, until the 15 s deadline", async () => {
    const { svc, p } = scriptedPlayer(uri("cur"), [uri("x")], { repeatOne: true });
    const done = svc.saveQueue().then(
      () => "ok",
      () => "err",
    );
    await vi.advanceTimersByTimeAsync(20_000);
    await done;
    console.log(`M8: nextTrack calls over the stalled walk = ${p.nexts}`);
    // 15 s / 1.5 s = 10 nudges plus the walk's own skips; every 150 ms would be about 90.
    expect(p.nexts).toBeLessThanOrEqual(15);
    // Lane 70395 (finding 70374-3): and no slower than once per 1.5 s. Fake timers fake Date.now()
    // too, so the count is fixed (11 at main); nudged every 3 s it is 6.
    expect(p.nexts).toBeGreaterThanOrEqual(9);
    expect(p.volume).toBe(50);
  });

  it("M9: a paused device is resumed before the walk, and the queue is saved", async () => {
    const { svc, p } = scriptedPlayer(uri("cur"), [uri("x"), uri("y")], { paused: true });
    const done = svc.saveQueue();
    done.catch(() => {});
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
    expect(p.resumes).toBe(1);
    expect(p.saved).toEqual([uri("x"), uri("y")]);
  });

  it("control: a playing device is not resumed", async () => {
    const { svc, p } = scriptedPlayer(uri("cur"), [uri("x")]);
    const done = svc.saveQueue();
    done.catch(() => {});
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
    expect(p.resumes).toBe(0);
    expect(p.saved).toEqual([uri("x")]);
  });
});
