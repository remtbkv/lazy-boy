// Lane 71792, finding 71787-11: during a 429 or an outage, two visible windows traded the
// now-playing lead and defeated the backoff. The leader backed off (60 s on errors, up to 5 min on
// a 429) and broadcast nothing; the other window's rescue, seeing no state for 4 poll periods,
// claimed the lead and polled at once; the first window's rescue claimed it back; and so on, about
// one poll per 30 s. Now the leader relays its backoff ({type: "backoff", until}) and a follower
// neither rescues nor, if it takes the lead, polls before it.
//
// Harness: lane 71544's (batch/71744, tests/lane71544-now-playing-two-visible-tabs-floor.test.ts,
// itself lane 70160's): two real providers (src/components/now-playing-context.tsx) in one test,
// each called as a function with its effects run after the call, over one shared BroadcastChannel
// fake, one Web Locks fake and one fetch stub. Both tabs share `document`, so both are visible.
// Real: the provider, now-playing-poll.ts, user-storage.ts, build-skew.ts. No network.
import { afterEach, describe, expect, it, vi } from "vitest";
import { BACKOFF_BASE_MS, MAX_BACKOFF_MS, MAX_RETRY_AFTER_MS, STEADY_MS } from "@/lib/now-playing-poll";

const UID = "u71792";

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
vi.mock("@/components/user-context", () => ({ useUid: () => "u71792" }));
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
const OPEN = STEADY_MS + 4_000; // tab B opens in front: it takes the lead and polls at once
const DOWN_AT = 60_000; // the outage starts here
// A song with no end in the window: every ok poll is the steady one.
const playing = { track: { id: "a", title: "a", artist: "x", albumImage: null }, isPlaying: true, progressMs: 10_000, durationMs: 3_600_000, context: null };

type Failure = { status: 503 } | { status: 429; retryAfterS: number };

async function setup(failure: Failure) {
  vi.useFakeTimers({ now: T0 });
  SharedBC.all = [];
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
    const t = Date.now() - T0;
    npCalls.push(t);
    if (t < DOWN_AT) return new Response(JSON.stringify({ playing, u: UID }), { status: 200 });
    if (failure.status === 429) return new Response("{}", { status: 429, headers: { "Retry-After": String(failure.retryAfterS) } });
    return new Response("{}", { status: 503 });
  });
  vi.resetModules();
  const { NowPlayingProvider } = await import("@/components/now-playing-context");
  const mount = async () => {
    prov.refs = [];
    prov.effects = [];
    NowPlayingProvider({ children: null });
    for (const fn of prov.effects) fn();
    await vi.advanceTimersByTimeAsync(0);
  };
  return { npCalls, mount };
}

const gaps = (calls: number[]) => calls.slice(1).map((t, i) => t - calls[i]);

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("71787-11: two visible windows hold the leader's backoff", () => {
  it("a 10-minute outage (503): the polls follow one ladder (12, 24, 48, then 60 s), no window polls in between", async () => {
    const { npCalls, mount } = await setup({ status: 503 });
    await mount(); // A leads and polls at 0
    await vi.advanceTimersByTimeAsync(OPEN);
    await mount(); // B opens in front and takes the lead
    await vi.advanceTimersByTimeAsync(DOWN_AT + TEN_MIN - OPEN);
    const down = npCalls.filter((t) => t >= DOWN_AT);
    const ladder = [1, 2, 3].map((f) => BACKOFF_BASE_MS * 2 ** f);
    expect(gaps(down).slice(0, 3)).toEqual(ladder);
    expect(gaps(down).slice(3).every((g) => g === MAX_BACKOFF_MS)).toBe(true);
    // 10 minutes: the first failure, three rungs (84 s), then one per minute.
    expect(down.length).toBeLessThanOrEqual(1 + 3 + Math.ceil((TEN_MIN - 84_000) / MAX_BACKOFF_MS));
  });

  it("a 429 with a 5-minute Retry-After: one poll per Retry-After, not one per rescue", async () => {
    const { npCalls, mount } = await setup({ status: 429, retryAfterS: 300 });
    await mount();
    await vi.advanceTimersByTimeAsync(OPEN);
    await mount();
    await vi.advanceTimersByTimeAsync(DOWN_AT + TEN_MIN - OPEN);
    const down = npCalls.filter((t) => t >= DOWN_AT);
    expect(gaps(down)).toEqual(Array(down.length - 1).fill(MAX_RETRY_AFTER_MS));
    expect(down.length).toBeLessThanOrEqual(3);
  });

  it("control: with no outage the two windows poll on the steady cadence and the rescue never claims", async () => {
    const { npCalls, mount } = await setup({ status: 503 });
    await mount();
    await vi.advanceTimersByTimeAsync(OPEN);
    await mount();
    await vi.advanceTimersByTimeAsync(DOWN_AT - OPEN - 1);
    // A polled at 15 s, before B opened, so B's inherited state was fresh: it continues the schedule.
    expect(npCalls).toEqual([0, STEADY_MS, 2 * STEADY_MS, 3 * STEADY_MS]);
  });
});
