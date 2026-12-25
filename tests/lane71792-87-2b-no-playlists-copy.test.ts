// Lane 71792, finding 71787-2, the copy half (pending Rem): a sheet opened on a library the scan
// found empty said "Loading your playlists…" forever. Now DockLoader marks an answer with no
// playlists and a sync stamp as `libraryEmpty`, and the sheet says "No playlists yet." for it.
// Before any answer, or while the first scan has not stamped, it still says "Loading…".
//
// No DOM: DockLoader is called as a function with React's hooks stubbed by slots (the approach of
// main's tests/lane70405-harness.ts), its effect run once as on mount, ActionDock a probe; then
// the real ActionDock and its sheet are called the same way and their trees read.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copy } from "./copy-text";

const H = vi.hoisted(() => ({ slots: [] as { v: unknown }[], i: 0, effects: [] as (() => void)[], probe: null as null | Record<string, unknown> }));
vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  const useState = (init: unknown) => {
    const k = H.i++;
    H.slots[k] ??= { v: typeof init === "function" ? (init as () => unknown)() : init };
    const s = H.slots[k];
    return [s.v, (u: unknown) => void (s.v = typeof u === "function" ? (u as (p: unknown) => unknown)(s.v) : u)];
  };
  return {
    ...real,
    useLayoutEffect: () => {}, // converge's sheet sets its motion's origin
    useState,
    useRef: (init: unknown) => {
      const k = H.i++;
      H.slots[k] ??= { v: { current: init } };
      return H.slots[k].v;
    },
    useEffect: (fn: () => void) => void H.effects.push(fn),
    useTransition: () => [false, (fn: () => unknown) => void fn()],
  };
});
const answer = vi.hoisted(() => ({ next: null as unknown }));
vi.mock("@/app/(app)/history-actions", () => ({ dockDataAction: async () => answer.next }));
vi.mock("@/app/(app)/actions", () => ({}));
vi.mock("@/components/playlists-sync", () => ({ PlaylistsSync: () => null }));
vi.mock("@/lib/clean-progress", () => ({ writeCleanActive: () => {} }));
vi.mock("@/components/user-context", () => ({ useUid: () => "aaaaaaaaaaaa" }));
vi.mock("@/components/now-playing-context", () => ({ useNowPlaying: () => ({}) }));
vi.mock("@/lib/np-change", () => ({ playThenShow: async () => ({ ok: true }) }));
vi.mock("@/lib/home-recovery", () => ({ settleAction: (p: unknown) => p }));
vi.mock("@/lib/toast", () => ({ toast: { success: () => {}, error: () => {} } }));

const { ActionDock } = await import("@/app/(app)/home/dock");
const { DockLoader } = await import("@/app/(app)/home/dock-loader");

type El = { type: unknown; props: Record<string, unknown> };
const walk = (n: unknown, out: El[] = []): El[] => {
  if (Array.isArray(n)) n.forEach((c) => walk(c, out));
  else if (n && typeof n === "object" && "props" in n) {
    out.push(n as El);
    walk((n as El).props.children, out);
  }
  return out;
};
const text = (n: unknown): string => {
  if (n == null || typeof n === "boolean") return "";
  if (typeof n === "string" || typeof n === "number") return String(n);
  if (Array.isArray(n)) return n.map(text).join("");
  if (typeof n === "object" && "props" in n) return text((n as El).props.children);
  return "";
};
const call = (C: unknown, p: Record<string, unknown>) => {
  H.i = 0;
  return (C as (p: unknown) => unknown)(p);
};

/** DockLoader's props for ActionDock after its mount load answers `a`. */
async function loaderProps(a: unknown) {
  answer.next = a;
  call(DockLoader, {});
  for (const fn of H.effects.splice(0)) fn();
  await new Promise((r) => setTimeout(r, 0));
  return (call(DockLoader, {}) as El).props;
}

/** The text of the Merge sheet opened on ActionDock with these props. */
function mergeSheetText(props: Record<string, unknown>) {
  const full = { playlists: [], backupPref: false, syncedAt: null, ...props };
  const pill = walk(call(ActionDock, full)).find(
    (e) => e.type === "button" && Array.isArray(e.props.children) && (e.props.children as unknown[]).includes(copy("HM7")),
  )!;
  (pill.props.onClick as (e: unknown) => void)({ currentTarget: { getBoundingClientRect: () => ({ left: 0, bottom: 0 }) } });
  const sheet = walk(call(ActionDock, full)).find((e) => typeof e.type === "function" && (e.type as { name: string }).name === "ActionSheet")!;
  const dockSlots = H.slots;
  H.slots = [];
  try {
    return text(call(sheet.type, sheet.props));
  } finally {
    H.slots = dockSlots;
  }
}

beforeEach(() => {
  H.slots = [];
  H.effects = [];
  vi.stubGlobal("window", { innerWidth: 1200, addEventListener: () => {}, removeEventListener: () => {} });
  vi.stubGlobal("document", { body: { style: { overflow: "auto" } } });
  vi.stubGlobal("performance", { ...performance, mark: () => undefined });
});
afterEach(() => vi.unstubAllGlobals());

describe("71787-2 copy: libraryEmpty from DockLoader", () => {
  it("an empty answer with a sync stamp: the library has none", async () => {
    expect((await loaderProps({ playlists: [], backupPref: false, syncedAt: "2026-12-19T07:00:00.000Z" })).libraryEmpty).toBe(true);
  });
  it("an empty answer with no stamp (the first scan still running): not empty, still loading", async () => {
    expect((await loaderProps({ playlists: [], backupPref: false, syncedAt: null })).libraryEmpty).toBe(false);
  });
  it("before any answer: not empty", () => {
    answer.next = new Promise(() => {});
    expect((call(DockLoader, {}) as El).props.libraryEmpty).toBe(false);
  });
});

describe("71787-2 copy: what the sheet says with no playlists", () => {
  it("libraryEmpty: No playlists yet.", () => {
    expect(mergeSheetText({ libraryEmpty: true })).toContain(copy("HM17"));
  });
  it("otherwise: Loading your playlists…", () => {
    const t = mergeSheetText({});
    expect(t).toContain(copy("HM18"));
    expect(t).not.toContain(copy("HM17"));
  });
});
