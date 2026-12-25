// Lane 71790, finding 71785-1: a Save queue walk that a refused skip cuts short saves the songs
// walked so far (intended: the catch keeps them) but answered exactly like a whole save, so the
// dock said `Saved to "…"` while the rest of the queue was still on the device. Known answers:
// - queue [q1..q5], the third skip refused: 2 songs saved, the answer carries partial: true;
// - the same queue walked to its end: 5 songs saved, no partial flag;
// - a walk that finished and whose seek back failed is whole (no partial flag);
// - saveQueueAction passes the flag through to the dock.
// Harness: tests/save-queue.test.ts's scripted player. Global fetch throws, so a call this file
// did not script never reaches Spotify.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Service } from "@/lib/spotify/service";
import { SpotifyError } from "@/lib/spotify/client";
import { copy } from "./copy-text";

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({ unstable_rethrow: () => {}, redirect: () => {} }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/lib/auth", () => ({}));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requireActionUser: async () => ({ uid: ownerUid(), admin: true }) };
});
const fakeSave = vi.hoisted(() => ({ result: null as unknown }));
vi.mock("@/lib/session", () => ({
  getSpotify: async () => ({ saveQueue: async () => fakeSave.result }),
}));
// Land 71758: converge's saveQueueAction walks on its own refreshing client (finding 8024-2), after getSpotify's gate.
vi.mock("@/lib/spotify", async (orig) => ({
  ...(await orig<typeof import("@/lib/spotify")>()),
  spotifyClient: () => ({ saveQueue: async () => fakeSave.result }),
}));

const uri = (id: string) => `spotify:track:${id}`;
const track = (u: string) => ({ id: u.split(":")[2], uri: u, name: u });

type Opts = { failNextAt?: number; failSeek?: boolean };

function scriptedPlayer(current: string, queue: string[], context: string[], opts: Opts = {}) {
  const p = {
    playing: current as string | null,
    nexts: 0,
    queue: [...queue],
    context: [...context],
    saved: [] as string[],
  };
  const svc = new Service(async () => "t");
  let reads = 0;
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
        ? { isPlaying: true, progressMs: 0, trackId: p.playing.split(":")[2], trackUri: p.playing, volumePercent: 0 }
        : null;
    },
    resumePlayback: async () => {},
    setVolume: async () => {},
    addToQueue: async (u: string) => {
      p.queue.push(u);
    },
    nextTrack: async () => {
      p.nexts++;
      if (opts.failNextAt !== undefined && p.nexts >= opts.failNextAt) {
        throw new SpotifyError(403, '{"error":{"status":403,"message":"Player command failed: Restriction violated"}}');
      }
      p.playing = p.queue.shift() ?? p.context.shift() ?? null;
    },
    currentlyPlaying: async () => (p.playing ? { track: track(p.playing), progressMs: 0 } : null),
    seek: async () => {
      if (opts.failSeek) throw new SpotifyError(502, "Bad gateway.");
    },
    createPlaylist: async (name: string) => ({ id: "pl1", name }),
    addItems: async (_id: string, uris: string[]) => {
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
  const out = svc.saveQueue();
  await vi.runAllTimersAsync();
  return out;
}

describe("71785-1: Save queue says when the walk was cut short", () => {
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

  it("a refused third skip: 2 of 5 saved, partial", async () => {
    const q = ["q1", "q2", "q3", "q4", "q5"].map(uri);
    const { svc, p } = scriptedPlayer(uri("cur"), q, [uri("z1")], { failNextAt: 3 });
    const r = await run(svc);
    expect(p.saved).toEqual([uri("q1"), uri("q2")]);
    expect(r.count).toBe(2);
    expect(r.partial).toBe(true);
  });

  it("the whole queue walked: 5 saved, not partial", async () => {
    const q = ["q1", "q2", "q3", "q4", "q5"].map(uri);
    const { svc, p } = scriptedPlayer(uri("cur"), q, [uri("z1")]);
    const r = await run(svc);
    expect(p.saved).toEqual(q);
    expect(r.count).toBe(5);
    expect(r.partial).toBeUndefined();
  });

  it("a finished walk whose seek back fails is whole, not partial", async () => {
    const q = ["q1", "q2"].map(uri);
    const { svc, p } = scriptedPlayer(uri("cur"), q, [uri("z1")], { failSeek: true });
    const r = await run(svc);
    expect(p.saved).toEqual(q);
    expect(r.partial).toBeUndefined();
  });

  it("saveQueueAction passes the flag to the dock", async () => {
    (await import("./owner-store")).ownerStore(); // names the owner's database for forUser
    fakeSave.result = { id: "l71790sq1", name: copy("ER39", { time: "x" }), count: 2, partial: true };
    const { saveQueueAction } = await import("@/app/(app)/actions");
    expect(await saveQueueAction(process.env.OWNER_UID as string)).toEqual({ ok: true, name: copy("ER39", { time: "x" }), count: 2, partial: true });
    fakeSave.result = { id: "l71790sq2", name: copy("ER39", { time: "y" }), count: 5 };
    expect(await saveQueueAction(process.env.OWNER_UID as string)).toEqual({ ok: true, name: copy("ER39", { time: "y" }), count: 5 });
  });
});
