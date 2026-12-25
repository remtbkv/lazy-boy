// Lane 71792, finding 71787-2, the dock's half: a pill that opens a sheet tells the loader
// (onOpen), so a list read at mount is asked for again when it is missing, empty or stale; a
// failed load keeps its Retry; and PlaylistsSync gets the loader's onLibraryChanged as its
// onRefresh. DockLoader's half is tests/lane71792-87-2-dock-list-reload.test.ts.
//
// No DOM test environment: ActionDock is called as a function with React's useState stubbed by a
// slot list (the approach of main's tests/lane70405-harness.ts), and the tree it returns is
// walked for the pills. Stubbed: every module dock.tsx imports that reaches the server or the
// player.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copy } from "./copy-text";

const H = vi.hoisted(() => ({ slots: [] as { v: unknown }[], i: 0 }));
vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useState: (init: unknown) => {
      const k = H.i++;
      H.slots[k] ??= { v: typeof init === "function" ? (init as () => unknown)() : init };
      const s = H.slots[k];
      return [s.v, (u: unknown) => void (s.v = typeof u === "function" ? (u as (p: unknown) => unknown)(s.v) : u)];
    },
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
const { PlaylistsSync } = await import("@/components/playlists-sync");

type El = { type: unknown; props: Record<string, unknown> };
const walk = (n: unknown, out: El[] = []): El[] => {
  if (Array.isArray(n)) n.forEach((c) => walk(c, out));
  else if (n && typeof n === "object" && "props" in n) {
    out.push(n as El);
    walk((n as El).props.children, out);
  }
  return out;
};
const render = (p: Record<string, unknown>) => {
  H.i = 0;
  return walk((ActionDock as (p: unknown) => unknown)({ playlists: [], backupPref: false, syncedAt: null, ...p }));
};
const pill = (tree: El[], label: string) =>
  tree.find((e) => e.type === "button" && Array.isArray(e.props.children) && (e.props.children as unknown[]).includes(label))!;
const click = (b: El) => (b.props.onClick as (e: unknown) => void)({ currentTarget: { getBoundingClientRect: () => ({ left: 0, bottom: 0 }) } });

let calls: string[];
const spies = () => ({
  onOpen: () => void calls.push("open"),
  onRetry: () => void calls.push("retry"),
  onLibraryChanged: () => void calls.push("library"),
});

beforeEach(() => {
  H.slots = [];
  calls = [];
  vi.stubGlobal("window", { innerWidth: 1200 });
});
afterEach(() => vi.unstubAllGlobals());

describe("71787-2: ActionDock tells the loader a sheet is opening", () => {
  it.each([copy("HM1"), copy("HM3"), copy("HM7"), copy("HM9")])("%s calls onOpen", (label) => {
    click(pill(render(spies()), label));
    expect(calls).toEqual(["open"]);
  });

  it("Save queue opens no sheet and asks nothing", () => {
    click(pill(render(spies()), copy("HM5")));
    expect(calls).toEqual([]);
  });

  it("after a failed load the pill retries instead", () => {
    click(pill(render({ ...spies(), loadFailed: true }), copy("HM7")));
    expect(calls).toEqual(["retry"]);
  });

  it("PlaylistsSync gets onLibraryChanged as its onRefresh", () => {
    const s = spies();
    const el = render(s).find((e) => e.type === PlaylistsSync)!;
    expect(el.props.onRefresh).toBe(s.onLibraryChanged);
  });
});
