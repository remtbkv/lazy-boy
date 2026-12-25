// Lane 71792, finding 71787-10, Subtract's picker (pending Rem): a row's aria-pressed says on or off,
// the same for a base pick and a subtract pick, and the B and S badges had no text alternative, so
// a screen reader could not tell which group a playlist was in. The subtract badges now carry
// role="img" and an aria-label ("Base", "Subtract 2"); their visible text is unchanged, and Merge's
// numbers and the single-pick dot are untouched.
//
// No DOM: the sheet is reached through ActionDock with React's hooks stubbed (the approach of main's
// tests/lane70405-harness.ts) and SelectionBadge, taken from a row, is called with each case.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copy } from "./copy-text";

const H = vi.hoisted(() => ({ slots: [] as { v: unknown }[], i: 0 }));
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
    useRef: (init: unknown) => ({ current: init }),
    useEffect: () => {},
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
const nameOf = (e: El) => (typeof e.type === "function" ? (e.type as { name: string }).name : "");

/** SelectionBadge, taken from a row of the Subtract sheet. */
function badgeComponent() {
  const props = { playlists: [{ id: "p1", name: "One", trackCount: 1, image: null }], backupPref: false, syncedAt: null };
  const pill = walk(call(ActionDock, props)).find(
    (e) => e.type === "button" && Array.isArray(e.props.children) && (e.props.children as unknown[]).includes(copy("HM9")),
  )!;
  (pill.props.onClick as (e: unknown) => void)({ currentTarget: { getBoundingClientRect: () => ({ left: 0, bottom: 0 }) } });
  const sheet = walk(call(ActionDock, props)).find((e) => nameOf(e) === "ActionSheet")!;
  H.slots = [];
  return walk(call(sheet.type, sheet.props)).find((e) => nameOf(e) === "SelectionBadge")!.type as (p: unknown) => El;
}

beforeEach(() => {
  H.slots = [];
  vi.stubGlobal("window", { innerWidth: 1200, addEventListener: () => {}, removeEventListener: () => {} });
  vi.stubGlobal("document", { body: { style: { overflow: "auto" } }, activeElement: null });
});
afterEach(() => vi.unstubAllGlobals());

describe("71787-10: Subtract's badges name their group", () => {
  it("a base pick reads Base; a subtract pick reads Subtract and its number; the visible text is unchanged", () => {
    const Badge = badgeComponent();
    const base = Badge({ action: "subtract", baseIdx: 0, otherIdx: -1 });
    expect([base.props.role, base.props["aria-label"], base.props.children]).toEqual(["img", copy("CP1"), copy("CP3")]);
    const sub = Badge({ action: "subtract", baseIdx: -1, otherIdx: 1 });
    expect([sub.props.role, sub.props["aria-label"], sub.props.children]).toEqual(["img", copy("CP5", { n: 2 }), copy("CP4", { n: 2 })]);
  });

  it("Merge's numbers and the single-pick dot are untouched", () => {
    const Badge = badgeComponent();
    const merge = Badge({ action: "ordered", baseIdx: 2, otherIdx: -1 });
    expect([merge.props.role, merge.props["aria-label"], merge.props.children]).toEqual([undefined, undefined, 3]);
    const dot = Badge({ action: "single", baseIdx: 0, otherIdx: -1 });
    expect(dot.props["aria-label"]).toBeUndefined();
  });
});
