// Lane 70253 (hand mutants over Home's dock loader, src/app/(app)/home/dock-loader.tsx). The two
// tests that reached it (lane70203: the placeholder's `syncedAt: undefined`; lane7951: a rejected
// load sets `failed` and Retry clears it) never let a load SUCCEED with data, never unmount the
// dock, never press Retry twice and never read the `lb:dock-ready` mark, so dropping `setData(d)`,
// the mark, the single-flight guard or either `alive` write passed the full npm test. Each case
// below names the mutant it fails on.
//
// The repo has no DOM test environment: DockLoader is called as a function with React's hooks
// stubbed (lane7951's style). useState and useRef keep one slot per hook in call order across
// renders (data 0, failed 1, alive 2, loading 3); useEffect records its body so a case can mount
// (run it), unmount (run its cleanup) or remount (both, as React's StrictMode does in dev).
// Real: dock-loader.tsx. Stubbed: dockDataAction (answers the case settles by hand), ActionDock.
import { beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({ slots: [] as unknown[], i: 0, effects: [] as (() => void | (() => void))[] }));
const action = vi.hoisted(() => ({
  calls: 0,
  pending: [] as { resolve: (v: unknown) => void; reject: (e: unknown) => void }[],
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useState: (init: unknown) => {
      const i = hooks.i++;
      if (!(i in hooks.slots)) hooks.slots[i] = init;
      return [hooks.slots[i], (v: unknown) => void (hooks.slots[i] = v)];
    },
    useRef: (init: unknown) => {
      const i = hooks.i++;
      if (!(i in hooks.slots)) hooks.slots[i] = { current: init };
      return hooks.slots[i];
    },
    useEffect: (fn: () => void | (() => void)) => void hooks.effects.push(fn),
  };
});
vi.mock("@/app/(app)/history-actions", () => ({
  dockDataAction: () => {
    action.calls++;
    return new Promise((resolve, reject) => action.pending.push({ resolve, reject }));
  },
}));
vi.mock("@/app/(app)/home/dock", () => ({ ActionDock: () => null }));

const { DockLoader } = await import("@/app/(app)/home/dock-loader");

type Props = {
  playlists: unknown[];
  backupPref: boolean;
  syncedAt: string | null | undefined;
  loadFailed: boolean;
  onRetry: () => void;
};
function render(): Props {
  hooks.i = 0;
  hooks.effects = [];
  return (DockLoader() as unknown as { props: Props }).props;
}
// Mount: render, then run the effect (React runs it after the first commit). Returns its cleanup.
function mount(): () => void {
  render();
  const cleanup = hooks.effects[0]();
  return typeof cleanup === "function" ? cleanup : () => {};
}
const flush = () => new Promise((r) => setTimeout(r, 0));

const LANDED = {
  playlists: [{ id: "p1", name: "Road", trackCount: 3 }],
  backupPref: true,
  syncedAt: "2026-12-11T09:00:00.000Z",
};

let marks: string[] = [];
beforeEach(() => {
  hooks.slots = [];
  hooks.i = 0;
  action.calls = 0;
  action.pending = [];
  marks = [];
  vi.spyOn(performance, "mark").mockImplementation(((name: string) => {
    marks.push(name);
    return undefined as unknown as PerformanceMark;
  }) as typeof performance.mark);
});

describe("dock-loader.tsx (lane 70253 hand mutants)", () => {
  it("a load that answers puts the library, the backup pref and the landed stamp on the dock (mutant: drop setData)", async () => {
    mount();
    expect(action.calls).toBe(1);
    action.pending[0].resolve(LANDED);
    await flush();
    const p = render();
    console.log(`70253 dock after data: playlists=${p.playlists.length} syncedAt=${p.syncedAt} loadFailed=${p.loadFailed}`);
    expect(p.playlists).toEqual(LANDED.playlists);
    expect(p.backupPref).toBe(true);
    expect(p.syncedAt).toBe(LANDED.syncedAt);
    expect(p.loadFailed).toBe(false);
  });

  it("the arrival marks lb:dock-ready once, the name /usage and the metrics allow-list read (mutants: drop or rename the mark)", async () => {
    mount();
    action.pending[0].resolve(LANDED);
    await flush();
    console.log(`70253 marks: ${JSON.stringify(marks)}`);
    expect(marks).toEqual(["lb:dock-ready"]);
  });

  it("a failed load marks nothing", async () => {
    mount();
    action.pending[0].reject(new Error("store blip"));
    await flush();
    expect(marks).toEqual([]);
    expect(render().loadFailed).toBe(true);
  });

  it("a dock unmounted before its data lands takes neither the data nor the mark (mutants: drop the alive check, drop the cleanup)", async () => {
    const unmount = mount();
    unmount();
    action.pending[0].resolve(LANDED);
    await flush();
    console.log(`70253 after unmount: data slot playlists=${(hooks.slots[0] as Props).playlists.length}, marks=${JSON.stringify(marks)}`);
    expect(marks).toEqual([]);
    expect((hooks.slots[0] as Props).playlists).toEqual([]);
  });

  it("two Retry presses before the first answers send one load (mutant: drop the single-flight guard)", async () => {
    mount();
    action.pending[0].reject(new Error("store blip"));
    await flush();
    const failed = render();
    expect(failed.loadFailed).toBe(true);
    failed.onRetry();
    failed.onRetry();
    console.log(`70253 two Retry presses: dockDataAction calls = ${action.calls} (want 2: the mount's and one retry)`);
    expect(action.calls).toBe(2);
    action.pending[1].resolve(LANDED);
    await flush();
    const p = render();
    expect(p.loadFailed).toBe(false);
    expect(p.playlists).toEqual(LANDED.playlists);
  });

  it("Retry works again after a second failure (the guard is released on every settle)", async () => {
    mount();
    action.pending[0].reject(new Error("one"));
    await flush();
    render().onRetry();
    action.pending[1].reject(new Error("two"));
    await flush();
    render().onRetry();
    expect(action.calls).toBe(3);
  });

  it("StrictMode's dev remount (effect, cleanup, effect) still shows the data (mutant: drop `alive.current = true`)", async () => {
    const cleanup = mount();
    cleanup();
    const again = hooks.effects[0]();
    void again;
    // The remount's load() is refused by the single-flight guard; the first load is the one
    // that lands, and the remount's effect has set alive back.
    expect(action.calls).toBe(1);
    action.pending[0].resolve(LANDED);
    await flush();
    const p = render();
    console.log(`70253 StrictMode remount: playlists=${p.playlists.length}, marks=${JSON.stringify(marks)}`);
    expect(p.playlists).toEqual(LANDED.playlists);
    expect(marks).toEqual(["lb:dock-ready"]);
  });
});
