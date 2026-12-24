// Lane 72731 (second review of lane 72722's playback work). Lane 72729's lead handoff skipped the
// economy/freeze floor: a new leader reused the old state only when it was under 15 s old, and a
// tab that never led had no floor in its PollLoop, so in freeze (a 60 s floor) the window in view
// read Spotify at once on every `leader-hidden`, or 15 s after the relayed state: flipping tabs in
// one window with the app in view in another cost a read per 15 s instead of 60. A claim now
// reuses a state younger than max(15 s, the floor), starts the loop at that floor, and its first
// poll waits for a relayed backoff whether or not it continues from a state. Harness: lane 72729's
// (tests/lane72729-np-visible-takes-lead.test.ts), the other window played by a real
// leaderElection and a channel of its own.
import { afterEach, describe, expect, it, vi } from "vitest";
import { leaderElection, PollLoop, STEADY_MS, type PollOutcome } from "@/lib/now-playing-poll";

const UID = "u72731";

const prov = vi.hoisted(() => ({
  refs: [] as { current: unknown }[],
  effects: [] as (() => void | (() => void))[],
}));
vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useEffect: (fn: () => void | (() => void)) => {
      prov.effects.push(fn);
    },
    useRef: (v: unknown) => {
      const r = { current: v };
      prov.refs.push(r);
      return r;
    },
    // setPlaying keeps this provider's playingRef (its second ref) current, as its [playing]
    // effect would after a render. The refs array is captured per mount.
    useState: (v: unknown) => {
      const refs = prov.refs;
      return [v, (x: unknown) => (refs[1].current = x)];
    },
    useCallback: (fn: unknown) => fn,
  };
});
vi.mock("@/components/user-context", () => ({ useUid: () => "u72731" }));
vi.mock("@/app/(app)/actions", () => ({ playerSetPlayingAction: async () => ({ ok: true }) }));

// One channel name, every instance hears the others' posts (a macrotask later, cloned).
class SharedBC {
  static all: SharedBC[] = [];
  onmessage: ((e: { data: unknown }) => void) | null = null;
  closed = false;
  constructor(public name: string) {
    SharedBC.all.push(this);
  }
  postMessage(m: unknown) {
    const data = JSON.parse(JSON.stringify(m));
    for (const o of SharedBC.all) {
      if (o === this || o.closed || o.name !== this.name) continue;
      setTimeout(() => {
        if (!o.closed) o.onmessage?.({ data });
      }, 0);
    }
  }
  close() {
    this.closed = true;
  }
}

// The Web Locks stand-in of tests/now-playing-poll.test.ts: a queue, and steal.
type LockEntry = { cb: () => Promise<void>; resolve: () => void; reject: (e: unknown) => void };
class FakeLocks {
  private holder: { reject: (e: unknown) => void; resolve: () => void } | null = null;
  private queue: LockEntry[] = [];
  request(_name: string, opts: { signal?: AbortSignal; steal?: boolean }, cb: () => Promise<void>) {
    return new Promise<void>((resolve, reject) => {
      const entry = { cb, resolve, reject };
      if (opts.steal) {
        this.holder?.reject(new DOMException("stolen", "AbortError"));
        this.holder = null;
        this.grant(entry);
        return;
      }
      if (!this.holder) {
        this.grant(entry);
        return;
      }
      this.queue.push(entry);
      opts.signal?.addEventListener("abort", () => {
        const i = this.queue.indexOf(entry);
        if (i >= 0) {
          this.queue.splice(i, 1);
          reject(new DOMException("aborted", "AbortError"));
        }
      });
    });
  }
  private grant(entry: LockEntry) {
    const h = { reject: entry.reject, resolve: entry.resolve };
    this.holder = h;
    void entry.cb().then(() => {
      if (this.holder !== h) return;
      this.holder = null;
      entry.resolve();
      const next = this.queue.shift();
      if (next) this.grant(next);
    });
  }
}

function memoryStorage() {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    key: (i: number) => [...m.keys()][i] ?? null,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k),
  };
}

const T0 = 1_000_000;
// A song with no end in the window: every poll is the steady (or floored) one.
const playing = { track: { id: "a", title: "a", artist: "x", albumImage: null }, isPlaying: true, progressMs: 10_000, durationMs: 3_600_000, context: null };

// The setup: fake timers, the shared fakes, and /api/now-playing answering with `floor.ms` as the
// server's minPollMs (the budget mode's NOW_PLAYING_MIN_POLL_MS). Returns the poll times.
async function setup(floorMs: number) {
  vi.useFakeTimers({ now: T0 });
  SharedBC.all = [];
  const floor = { ms: floorMs };
  const npCalls: number[] = [];
  const locks = new FakeLocks();
  vi.stubGlobal("localStorage", memoryStorage());
  vi.stubGlobal("sessionStorage", memoryStorage());
  vi.stubGlobal("document", { visibilityState: "visible", addEventListener: () => {}, removeEventListener: () => {} });
  vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {} });
  vi.stubGlobal("location", { reload: () => {} });
  vi.stubGlobal("requestAnimationFrame", () => 0);
  vi.stubGlobal("navigator", { locks });
  vi.stubGlobal("BroadcastChannel", SharedBC);
  vi.stubGlobal("fetch", async (url: RequestInfo | URL) => {
    if (String(url) === "/api/build") return new Response("{}", { status: 200 });
    npCalls.push(Date.now() - T0);
    return new Response(JSON.stringify({ playing, u: UID, minPollMs: floor.ms }), { status: 200 });
  });
  vi.resetModules();
  const { NowPlayingProvider } = await import("@/components/now-playing-context");
  // One tab: a fresh provider with its own refs, its effects run once (a mount).
  const mount = async () => {
    prov.refs = [];
    prov.effects = [];
    NowPlayingProvider({ children: null });
    for (const fn of prov.effects) fn();
    await vi.advanceTimersByTimeAsync(0);
  };
  return { npCalls, floor, locks, mount };
}


afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const LOCK = `lb-nowplaying-leader@${UID}`;
const CHANNEL = `lb-nowplaying@${UID}`;
const gaps = (calls: number[]) => calls.slice(1).map((t, i) => t - calls[i]);
const FREEZE_MS = 60_000;
const view = (v: "visible" | "hidden") => ((globalThis.document as unknown as { visibilityState: string }).visibilityState = v);

// The other window leads (in view) and relays one state at 1 s with the server's floor; tab A, in
// a window that is hidden when it mounts and in view from then on (no visibilitychange: a window
// already showing), follows it. At `handAtMs` the leader's tab hides and it sends `leader-hidden`.
// Returns A's poll times.
async function handoff(floorMs: number, handAtMs: number) {
  const { npCalls, locks, mount } = await setup(floorMs);
  const w = { leads: false };
  leaderElection(locks, LOCK, true, (lead) => (w.leads = lead));
  await vi.advanceTimersByTimeAsync(100);
  const bc = new SharedBC(CHANNEL);
  view("hidden");
  await mount(); // A queues behind the other window
  await vi.advanceTimersByTimeAsync(1_000 - (Date.now() - T0));
  bc.postMessage({ type: "state", playing, at: Date.now(), minPollMs: floorMs });
  await vi.advanceTimersByTimeAsync(10);
  view("visible");
  await vi.advanceTimersByTimeAsync(1_000 + handAtMs - (Date.now() - T0));
  expect(w.leads).toBe(true);
  bc.postMessage({ type: "leader-hidden" });
  await vi.advanceTimersByTimeAsync(10);
  expect(w.leads).toBe(false); // A leads
  await vi.advanceTimersByTimeAsync(200_000);
  return npCalls;
}

describe("72731: a lead handed over in economy or freeze keeps the server's floor", () => {
  it("freeze, the relayed state 20 s old at the handoff: A's first read comes a floor after it, not at once", async () => {
    const calls = await handoff(FREEZE_MS, 20_000);
    expect(calls[0]).toBe(1_000 + FREEZE_MS);
    expect(gaps(calls).every((g) => g === FREEZE_MS)).toBe(true);
  });

  it("freeze, the state 5 s old: A, which never led, continues from it at the floor, not at 15 s", async () => {
    const calls = await handoff(FREEZE_MS, 5_000);
    expect(calls[0]).toBe(1_000 + FREEZE_MS);
    expect(gaps(calls).every((g) => g === FREEZE_MS)).toBe(true);
  });

  it("control: no floor, the state 20 s old: A reads at once, then every 15 s (lane 72729)", async () => {
    const calls = await handoff(0, 20_000);
    expect(calls[0]).toBe(21_000);
    expect(gaps(calls).every((g) => g === STEADY_MS)).toBe(true);
  });
});

describe("72731: PollLoop.start honors a relayed backoff and a passed floor with a seed", () => {
  const loopOf = (calls: number[]) =>
    new PollLoop(async () => {
      calls.push(Date.now() - T0);
      return { kind: "ok", playing } as PollOutcome;
    }, () => true);

  it("seeded with a fresh state, a backoff to 48 s: the first poll waits for it", async () => {
    vi.useFakeTimers({ now: T0 });
    const calls: number[] = [];
    loopOf(calls).start({ playing, at: T0 }, T0 + 48_000);
    await vi.advanceTimersByTimeAsync(50_000);
    expect(calls).toEqual([48_000]);
  });

  it("seeded, the floor passed in: the first poll waits the floor", async () => {
    vi.useFakeTimers({ now: T0 });
    const calls: number[] = [];
    loopOf(calls).start({ playing, at: T0 }, 0, FREEZE_MS);
    await vi.advanceTimersByTimeAsync(65_000);
    expect(calls).toEqual([FREEZE_MS]);
  });
});
