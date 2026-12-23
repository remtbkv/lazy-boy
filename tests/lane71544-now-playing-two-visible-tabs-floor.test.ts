// Lane 71544, finding 70160-1 (decided by lane 71590, DECIDED.md Q21, option (a)): with two visible
// tabs in economy or freeze, the follower rescue claimed on a fixed 24 s clock while the leader
// polled at the floor, and the claimed lead, its state over 6 s old, polled at once, so the two
// tabs traded the lead and polled past the floor. The fix relays the server's minPollMs with each
// state and stretches the rescue to 4 poll periods at the floor.
// Two real providers (src/components/now-playing-context.tsx) run in one test, each called as a
// function with its effects run after the call (lane 70160's harness), over one shared
// BroadcastChannel fake, one Web Locks fake and one fetch stub. Both tabs share `document`, so
// both are visible. Real: the provider, now-playing-poll.ts, user-storage.ts, build-skew.ts.
// No network, no store, no Spotify.
import { afterEach, describe, expect, it, vi } from "vitest";
import { leaderElection } from "@/lib/now-playing-poll";
import { NOW_PLAYING_MIN_POLL_MS } from "@/lib/budget/modes";

const UID = "u71544";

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
vi.mock("@/components/user-context", () => ({ useUid: () => "u71544" }));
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
const TEN_MIN = 10 * 60_000;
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

const gaps = (calls: number[]) => calls.slice(1).map((t, i) => t - calls[i]);

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("70160-1: two visible tabs hold the budget's now-playing floor", () => {
  for (const mode of ["economy", "freeze"] as const) {
    const F = NOW_PLAYING_MIN_POLL_MS[mode];
    it(`${mode} (${F / 1000} s floor): after the second tab opens, no two polls are under the floor apart`, async () => {
      const { npCalls, mount } = await setup(F);
      await mount(); // tab A leads and polls at 0
      await vi.advanceTimersByTimeAsync(16_000);
      // tab B opens in front at 16 s: it takes the lead and, its state 16 s old (over the 15 s
      // STEADY_MS of Phase 4a; 10 s over 6 s before it), polls at once
      await mount();
      const opened = npCalls.length;
      expect(npCalls.slice(0, 2)).toEqual([0, 16_000]);
      await vi.advanceTimersByTimeAsync(TEN_MIN);
      const after = npCalls.slice(opened - 1);
      // One tab's count over the ten minutes from B's first poll: one poll per floor, plus that first one.
      expect({ polls: after.length, under: gaps(after).filter((g) => g < F) }).toEqual({ polls: TEN_MIN / F + 1, under: [] });
    });
  }

  it("freeze reached mid-visit: the follower learns the floor from the leader's relayed state", async () => {
    const F = NOW_PLAYING_MIN_POLL_MS.freeze;
    const { npCalls, floor, mount } = await setup(0); // normal: A's own replies carry no floor
    await mount();
    await vi.advanceTimersByTimeAsync(16_000);
    await mount(); // B leads from 16 s (A's state over the 15 s STEADY_MS old); A follows on B's broadcasts
    await vi.advanceTimersByTimeAsync(20_000);
    floor.ms = F; // the budget moves to freeze at 36 s: only B's replies say so
    await vi.advanceTimersByTimeAsync(15_000);
    const first = npCalls.findIndex((t) => t > 36_000); // B's first reply with the floor (46 s)
    await vi.advanceTimersByTimeAsync(TEN_MIN);
    const after = npCalls.slice(first);
    expect({ polls: after.length, under: gaps(after).filter((g) => g < F) }).toEqual({ polls: TEN_MIN / F + 1, under: [] });
  });

  it("control, normal: two visible tabs poll on the 15 s cadence (Phase 4a), the rescue never claims", async () => {
    const { npCalls, mount } = await setup(NOW_PLAYING_MIN_POLL_MS.normal);
    await mount();
    await vi.advanceTimersByTimeAsync(10_000);
    await mount();
    const opened = npCalls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(gaps(npCalls.slice(opened - 1))).toEqual(Array(4).fill(15_000));
  });

  it("freeze, two windows, the leader hidden and silent: the visible follower still rescues, after 4 poll periods at the floor", async () => {
    const { npCalls, locks, mount } = await setup(NOW_PLAYING_MIN_POLL_MS.freeze);
    await mount(); // A polls at 0, its reply sets the 60 s floor
    await vi.advanceTimersByTimeAsync(1_000);
    let bLeads = false;
    leaderElection(locks, `lb-nowplaying-leader@${UID}`, true, (lead) => (bLeads = lead)); // window 2 steals, then hides
    await vi.advanceTimersByTimeAsync(100);
    expect(bLeads).toBe(true);
    await vi.advanceTimersByTimeAsync(229_000); // 230 s: A's state is 230 s old, under 4 x 60 s
    expect(npCalls).toEqual([0]);
    // the rescue, checked every 2 x STEADY_MS (30 s from Phase 4a), claims at its 270 s tick: the
    // 240 s one finds the state 240 s old, not over
    await vi.advanceTimersByTimeAsync(45_000);
    expect({ bLeads, polls: npCalls.length }).toEqual({ bLeads: false, polls: 2 });
    expect(npCalls[1]).toBeGreaterThan(240_000);
  });
});
