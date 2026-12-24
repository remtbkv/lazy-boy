// Lane 72729 (review of lane 72722's Q4). Since 72722 a hidden leader polls every 45 s
// (HIDDEN_STEADY_MS) and relays each answer, so a second window in view, a follower, kept seeing a
// state under its rescue's 4 periods old and never took the lead: it showed the song up to 45 s
// late. A visible tab must get the visible cadence whenever it is visible: the hidden leader marks
// its states `hidden` and announces `leader-hidden` when its tab hides, and a visible follower
// takes the lead at once. Harness: lane 71544's (a real provider called as a function, its effects
// run after the call, over a shared BroadcastChannel fake, a Web Locks fake and a fetch stub); the
// hidden leader in another window is played by a real leaderElection and a channel of its own.
import { afterEach, describe, expect, it, vi } from "vitest";
import { leaderElection } from "@/lib/now-playing-poll";

const UID = "u72729";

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
vi.mock("@/components/user-context", () => ({ useUid: () => "u72729" }));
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

const LOCK = `lb-nowplaying-leader@${UID}`;
const CHANNEL = `lb-nowplaying@${UID}`;

// The other window: holds the lead hidden (or visible) and relays a state every `everyMs` while it leads.
async function otherWindow(locks: FakeLocks, opts: { everyMs: number; hidden: boolean }) {
  const w = { leads: false };
  leaderElection(locks, LOCK, true, (lead) => (w.leads = lead));
  await vi.advanceTimersByTimeAsync(100);
  const bc = new SharedBC(CHANNEL);
  const send = () => {
    if (w.leads) bc.postMessage({ type: "state", playing, at: Date.now(), ...(opts.hidden ? { hidden: true } : {}) });
  };
  setInterval(send, opts.everyMs);
  return { w, bc, send };
}

describe("72729: a visible window takes the lead from a hidden one at once", () => {
  it("a hidden leader's relayed state: the visible follower leads and polls every 15 s from then on", async () => {
    const { npCalls, locks, mount } = await setup(0);
    await mount(); // A, in view, polls at 0
    await vi.advanceTimersByTimeAsync(900);
    const { w } = await otherWindow(locks, { everyMs: 45_000, hidden: true }); // window 2 leads from 1 s, hidden
    expect(w.leads).toBe(true);
    await vi.advanceTimersByTimeAsync(45_100); // its first relayed state at 46 s
    expect(w.leads).toBe(false);
    await vi.advanceTimersByTimeAsync(180_000);
    const after = npCalls.filter((t) => t > 46_000);
    // A continues from the relayed state: its first poll one steady period after it, then 15 s apart.
    expect(after[0]).toBeLessThanOrEqual(46_000 + 15_000 + 200);
    expect(gaps(after).every((g) => g === 15_000)).toBe(true);
    expect(after.length).toBeGreaterThanOrEqual(12);
  });

  it("the leader's tab hides: its leader-hidden message hands the lead over at once", async () => {
    const { npCalls, locks, mount } = await setup(0);
    await mount();
    await vi.advanceTimersByTimeAsync(900);
    const { w, bc } = await otherWindow(locks, { everyMs: 15_000, hidden: false });
    await vi.advanceTimersByTimeAsync(20_000); // window 2 leads in view; A follows on its states
    expect(w.leads).toBe(true);
    bc.postMessage({ type: "leader-hidden" });
    await vi.advanceTimersByTimeAsync(100);
    expect(w.leads).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(npCalls.filter((t) => t > 21_000).length).toBeGreaterThanOrEqual(4);
  });

  it("control: a visible leader's states do not move the lead (70160-1, no trading)", async () => {
    const { npCalls, locks, mount } = await setup(0);
    await mount();
    await vi.advanceTimersByTimeAsync(900);
    const { w } = await otherWindow(locks, { everyMs: 15_000, hidden: false });
    await vi.advanceTimersByTimeAsync(180_000);
    expect({ leads: w.leads, polls: npCalls }).toEqual({ leads: true, polls: [0] });
  });
});
