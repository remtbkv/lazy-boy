// Lane 71799, lane 71782's C7 (pending Rem: 71782 For Rem 4): `/` serves Home in place through a beforeFiles rewrite
// in next.config.ts, so a bare-domain open makes no 307 to /home first, and the address bar keeps `/`.
// Known answers: (1) the config rewrites `/` to `/home` before the filesystem, and no src/app/page.tsx answers `/`
// with a redirect; (2) on `/` the chrome treats the page as Home: the arrow keys switch tabs and the Home tab's press
// (and the mark's) clears the search, as on /home, while on /usage the arrows still stand down; (3) a view opened at
// `/` is filed under /home in the metrics, where /usage reads Home's rows.
// The chrome is rendered by calling DenChrome with React's useEffect and useRef stubbed (its effects collected and run
// by hand) and next/navigation, the now-playing parts and the UI kit mocked.
import { existsSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const H = vi.hoisted(() => ({
  path: "/",
  pushed: [] as string[],
  resets: [] as string[],
  effects: [] as (() => void | (() => void))[],
  listeners: new Map<string, ((e: unknown) => void)[]>(),
  state: [] as unknown[],
  si: 0,
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useEffect: (fn: () => void | (() => void)) => {
      H.effects.push(fn);
    },
    useRef: (init: unknown) => ({ current: init }),
    // C5 (lane 71799) gave DenChrome state: one slot per useState call, kept across renders of a test.
    useState: (init: unknown) => {
      const k = H.si++;
      if (!(k in H.state)) H.state[k] = typeof init === "function" ? (init as () => unknown)() : init;
      return [H.state[k], (u: unknown) => (H.state[k] = typeof u === "function" ? (u as (p: unknown) => unknown)(H.state[k]) : u)];
    },
  };
});
vi.mock("next/navigation", () => ({
  usePathname: () => H.path,
  useRouter: () => ({ push: (h: string) => H.pushed.push(h), prefetch: () => {} }),
}));
vi.mock("next/link", () => ({ default: (p: unknown) => p }));
vi.mock("../src/app/(app)/actions", () => ({ logout: async () => {} }));
vi.mock("@/components/now-playing", () => ({ NowPlaying: () => null }));
vi.mock("@/components/now-playing-context", () => ({ useNowPlaying: () => ({ playing: null }) }));
vi.mock("@/components/ui/avatar", () => ({ Avatar: () => null, AvatarFallback: () => null, AvatarImage: () => null }));
vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: () => null,
  DropdownMenuContent: () => null,
  DropdownMenuItem: () => null,
  DropdownMenuSeparator: () => null,
  DropdownMenuTrigger: () => null,
}));
vi.mock("@/components/ui/button", () => ({ Button: () => null }));
vi.mock("@/components/user-context", () => ({ useUid: () => "u-test" }));
vi.mock("@/lib/search-cache", () => ({ clearStored: async () => {}, idbKV: async () => {} }));
vi.mock("@/lib/user-storage", () => ({ clearThisBrowser: async () => {}, userStorageName: (u: string, p: string) => p + u }));
vi.mock("@/lib/tab-reset", () => ({ announceTabReset: (k: string) => H.resets.push(k) }));

type El = { props?: Record<string, unknown> & { children?: unknown } };
function walk(node: unknown, out: El[] = []): El[] {
  if (Array.isArray(node)) node.forEach((n) => walk(n, out));
  else if (node && typeof node === "object" && "props" in node) {
    out.push(node as El);
    walk((node as El).props?.children, out);
  }
  return out;
}

async function render(at: string) {
  H.path = at;
  H.effects = [];
  H.si = 0;
  const { DenChrome } = await import("../src/app/(app)/chrome");
  const tree = DenChrome({ name: "Tester", image: null });
  for (const fn of H.effects) fn();
  return walk(tree);
}

function press(key: string) {
  const ev = { key, defaultPrevented: false, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, preventDefault() {} };
  for (const fn of H.listeners.get("keydown") ?? []) fn(ev);
}

beforeEach(() => {
  H.pushed = [];
  H.resets = [];
  H.state = [];
  H.listeners = new Map();
  vi.stubGlobal("window", {
    addEventListener: (t: string, fn: (e: unknown) => void) => H.listeners.set(t, [...(H.listeners.get(t) ?? []), fn]),
    removeEventListener: () => {},
    scrollY: 0,
    innerWidth: 1200,
  });
  vi.stubGlobal("document", { activeElement: null, querySelector: () => null });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("C7: `/` serves Home with no redirect", () => {
  it("rewrites / to /home before the filesystem, and no page answers / with a redirect", async () => {
    const config = (await import("../next.config")).default;
    const r = await config.rewrites?.();
    expect(r && !Array.isArray(r) ? r.beforeFiles : []).toContainEqual({ source: "/", destination: "/home" });
    expect(existsSync(path.join(__dirname, "../src/app/page.tsx"))).toBe(false);
  });

  it("on /, the arrow keys switch tabs from Home, as on /home", async () => {
    await render("/");
    press("ArrowRight");
    expect(H.pushed).toEqual(["/playlists"]);
    H.pushed = [];
    H.listeners = new Map();
    await render("/home");
    press("ArrowRight");
    expect(H.pushed).toEqual(["/playlists"]);
  });

  it("on /usage the arrow keys still stand down (the page owns them)", async () => {
    await render("/usage");
    press("ArrowRight");
    expect(H.pushed).toEqual([]);
  });

  it("on /, pressing the Home tab or the mark clears Home's search, as on /home", async () => {
    const els = await render("/");
    const homeLinks = els.filter((e) => e.props?.href === "/home" && typeof e.props?.onClick === "function");
    expect(homeLinks.length).toBe(2);
    for (const l of homeLinks) (l.props!.onClick as () => void)();
    expect(H.resets).toEqual(["home", "home"]);
    const other = els.find((e) => e.props?.href === "/playlists" && typeof e.props?.onClick === "function");
    (other!.props!.onClick as () => void)();
    expect(H.resets).toEqual(["home", "home"]);
  });

  it("a view opened at / is filed under /home in the metrics", async () => {
    const sent: string[] = [];
    vi.stubGlobal("navigator", {
      sendBeacon: (_u: string, b: Blob) => {
        void b.text().then((t) => sent.push(t));
        return true;
      },
    });
    const m = await import("../src/lib/metrics-client");
    m.setPage("/");
    for (let i = 0; i < 49; i++) m.recordAppEvent("lab");
    await vi.waitFor(() => expect(sent.length).toBe(1));
    const events = JSON.parse(sent[0]).events as { page: string; event: string }[];
    expect(events[0]).toMatchObject({ page: "/home", event: "pageview" });
  });
});
