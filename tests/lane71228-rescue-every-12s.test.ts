// Lane 71228, mutant C4: the two-window exception's rescue cadence. src/lib/now-playing-poll.ts:344-348
// "it goes 4 poll periods (24 s) without a fresh state and the provider's staleness rescue,
// checked every 2 (12 s), claims" and docs/NOW_PLAYING_LATENCY.md §7 "checked every 12 s". The
// existing pin (lane70885-fixed.test.ts "70885-3 pin") steals at 1 s, where a 12 s and an 18 s
// check both claim at 36 s, so `}, POLL_MS * 3);` at now-playing-context.tsx:548 passed every test.
// Here B steals just after A's poll at 12 s: a 12 s check claims at 48 s, an 18 s one at 54 s.
// Converge lane 71710: STEADY_MS is 15 s from Phase 4a, so the period is 15 s, the check every 30 s
// and the claim past 60 s. B steals just after A's poll at 30 s: a 30 s check claims at 120 s, a
// 45 s one (POLL_MS * 3) at 135 s.
// The real provider is tab A (lane 70885's harness in small); tab B is a bare leaderElection.
// Closes finding 71228-1; landed by lane 71247.
import { afterEach, describe, expect, it, vi } from "vitest";
import { leaderElection } from "@/lib/now-playing-poll";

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
    useState: (v: unknown) => [v, (x: unknown) => (prov.refs[1].current = x)],
    useCallback: (fn: unknown) => fn,
  };
});
vi.mock("@/components/user-context", () => ({ useUid: () => "u71228" }));
vi.mock("@/app/(app)/actions", () => ({ playerSetPlayingAction: async () => ({ ok: true }) }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const UID = "u71228";
const lockName = `lb-nowplaying-leader@${UID}`;
type Entry = { cb: () => Promise<void>; resolve: () => void; reject: (e: unknown) => void };
class Locks {
  private holder: Entry | null = null;
  private queue: Entry[] = [];
  request(_name: string, opts: { signal?: AbortSignal; steal?: boolean }, cb: () => Promise<void>) {
    return new Promise<void>((resolve, reject) => {
      const e = { cb, resolve, reject };
      if (opts.steal) {
        const h = this.holder;
        if (h) setTimeout(() => h.reject(new DOMException("stolen", "AbortError")), 10);
        this.holder = null;
        this.grant(e);
        return;
      }
      if (!this.holder) {
        this.grant(e);
        return;
      }
      this.queue.push(e);
      opts.signal?.addEventListener("abort", () => {
        const i = this.queue.indexOf(e);
        if (i >= 0) {
          this.queue.splice(i, 1);
          reject(new DOMException("aborted", "AbortError"));
        }
      });
    });
  }
  private grant(e: Entry) {
    this.holder = e;
    void e.cb().then(() => {
      if (this.holder !== e) return;
      this.holder = null;
      e.resolve();
      const n = this.queue.shift();
      if (n) this.grant(n);
    });
  }
}
class SilentBC {
  onmessage: unknown = null;
  postMessage() {}
  close() {}
}
const memoryStorage = () => {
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
};

describe("71228 C4: the two-window rescue is checked every 12 s", () => {
  it("B steals right after A's 30 s poll: A, visible, claims at the 120 s check", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const doc = { visibilityState: "visible", addEventListener: () => {}, removeEventListener: () => {} };
    const locks = new Locks();
    const npCalls: number[] = [];
    vi.stubGlobal("localStorage", memoryStorage());
    vi.stubGlobal("sessionStorage", memoryStorage());
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", { addEventListener: () => {}, removeEventListener: () => {} });
    vi.stubGlobal("location", { reload: () => {} });
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("navigator", { locks });
    vi.stubGlobal("BroadcastChannel", SilentBC);
    vi.stubGlobal("fetch", async (url: RequestInfo | URL) => {
      if (String(url) === "/api/build") return new Response("{}", { status: 200 });
      npCalls.push(Date.now() - 1_000_000);
      const playing = { track: { id: "a", title: "a", artist: "x", albumImage: null }, isPlaying: true, progressMs: 10_000, durationMs: 200_000, context: null };
      return new Response(JSON.stringify({ playing, u: UID }), { status: 200 });
    });
    vi.resetModules();
    const { NowPlayingProvider } = await import("@/components/now-playing-context");
    prov.refs = [];
    prov.effects = [];
    NowPlayingProvider({ children: null });
    for (const fn of prov.effects) fn();
    await vi.advanceTimersByTimeAsync(30_100);
    expect(npCalls).toEqual([0, 15_000, 30_000]); // A leads, visible, on the 15 s cadence (Phase 4a)
    const b = { leads: false };
    leaderElection(locks, lockName, true, (lead) => (b.leads = lead)); // window 2's tab steals, then that window is minimized
    await vi.advanceTimersByTimeAsync(100);
    expect(b.leads).toBe(true);
    await vi.advanceTimersByTimeAsync(119_000 - 30_200); // t = 119 s: the 60 s and 90 s checks found A's state 30 s and 60 s old, not over 60 s
    expect(npCalls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(2_000); // t = 121 s: the 120 s check finds it 90 s old and claims (a 45 s check would claim at 135 s)
    expect({ bLeads: b.leads, aPolls: npCalls.length }).toEqual({ bLeads: false, aPolls: 4 });
  });
});
