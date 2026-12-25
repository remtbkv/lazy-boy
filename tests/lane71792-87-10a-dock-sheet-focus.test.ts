// Lane 71792, finding 71787-10, the dock sheet's focus (pending Rem): the sheet is role="dialog"
// aria-modal but never took focus, so after Enter on a pill focus stayed on the pill under the
// scrim and Tab walked the rest of the dock first. Now the sheet takes focus when it opens
// (tabIndex -1, no outline) and gives it back to the element that had it when it closes.
//
// No DOM: ActionDock and its sheet are called as functions with React's hooks stubbed (the
// approach of main's tests/lane70405-harness.ts). React 19 passes `ref` as a prop, so the test
// attaches a fake element to the sheet's ref before running the sheet's effects.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copy } from "./copy-text";

const H = vi.hoisted(() => ({ slots: [] as { v: unknown }[], i: 0, effects: [] as (() => void | (() => void))[] }));
vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useLayoutEffect: () => {}, // converge's sheet sets its motion's origin
    useState: (init: unknown) => {
      const k = H.i++;
      H.slots[k] ??= { v: typeof init === "function" ? (init as () => unknown)() : init };
      const s = H.slots[k];
      return [s.v, (u: unknown) => void (s.v = typeof u === "function" ? (u as (p: unknown) => unknown)(s.v) : u)];
    },
    useRef: (init: unknown) => {
      const k = H.i++;
      H.slots[k] ??= { v: { current: init } };
      return H.slots[k].v;
    },
    useEffect: (fn: () => void | (() => void)) => void H.effects.push(fn),
    useTransition: () => [false, (fn: () => unknown) => void fn()],
  };
});
vi.mock("@/app/(app)/actions", () => ({}));
vi.mock("@/components/playlists-sync", () => ({ PlaylistsSync: () => null }));
vi.mock("@/lib/clean-progress", () => ({ writeCleanActive: () => {} }));
vi.mock("@/components/user-context", () => ({ useUid: () => "aaaaaaaaaaaa" }));
vi.mock("@/components/now-playing-context", () => ({ useNowPlaying: () => ({}) }));
vi.mock("@/lib/np-change", () => ({ playThenShow: async () => ({ ok: true }) }));
vi.mock("@/lib/home-recovery", () => ({ settleAction: (p: unknown) => p }));
vi.mock("@/lib/toast", () => ({ toast: { success: () => {}, error: () => {} } }));

const { ActionDock } = await import("@/app/(app)/home/dock");

type El = { type: unknown; props: Record<string, unknown> };
const walk = (n: unknown, out: El[] = []): El[] => {
  if (Array.isArray(n)) n.forEach((c) => walk(c, out));
  else if (n && typeof n === "object" && "props" in n) {
    out.push(n as El);
    walk((n as El).props.children, out);
  }
  return out;
};
const call = (C: unknown, p: Record<string, unknown>) => {
  H.i = 0;
  return (C as (p: unknown) => unknown)(p);
};

let focused: string[];
const fakeEl = (name: string) => ({ focus: () => void focused.push(name) });

beforeEach(() => {
  H.slots = [];
  H.effects = [];
  focused = [];
  vi.stubGlobal("window", { innerWidth: 1200, addEventListener: () => {}, removeEventListener: () => {} });
  vi.stubGlobal("document", { body: { style: { overflow: "auto" } }, activeElement: fakeEl("pill") });
});
afterEach(() => vi.unstubAllGlobals());

describe("71787-10: the dock sheet takes focus and gives it back", () => {
  it("focus moves into the sheet on open and back to the pill on close", () => {
    const props = { playlists: [], backupPref: false, syncedAt: null };
    const pill = walk(call(ActionDock, props)).find(
      (e) => e.type === "button" && Array.isArray(e.props.children) && (e.props.children as unknown[]).includes(copy("HM7")),
    )!;
    (pill.props.onClick as (e: unknown) => void)({ currentTarget: { getBoundingClientRect: () => ({ left: 0, bottom: 0 }) } });
    const sheetEl = walk(call(ActionDock, props)).find((e) => typeof e.type === "function" && (e.type as { name: string }).name === "ActionSheet")!;
    H.slots = [];
    H.effects = [];
    const dialog = walk(call(sheetEl.type, sheetEl.props)).find((e) => e.props.role === "dialog")!;
    expect(dialog.props.tabIndex).toBe(-1);
    (dialog.props.ref as { current: unknown }).current = fakeEl("sheet");
    const cleanups = H.effects.splice(0).map((fn) => fn());
    expect(focused).toEqual(["sheet"]);
    for (const c of cleanups) if (typeof c === "function") c();
    expect(focused).toEqual(["sheet", "pill"]);
  });
});
