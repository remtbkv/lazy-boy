// Lane 71792, finding 71787-12 (pending Rem): a track menu closes the moment an action is chosen,
// and the action's `pending` flag belonged to the menu that just unmounted, so nothing on screen
// said "Add to queue" was out until it answered; on a slow connection it got pressed again and the
// song was queued twice. Now each menu action shows a loading toast at once, and its answer
// replaces it (the same id).
//
// No DOM: TrackContextMenu is called as a function with React's hooks stubbed (the approach of
// main's tests/lane70405-harness.ts). Stubbed: the server actions (held until released), the
// toast (recorded), the now-playing provider, playThenShow.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copy } from "./copy-text";

const H = vi.hoisted(() => ({ slots: [] as { v: unknown }[], i: 0, pending: [] as Promise<unknown>[] }));
vi.mock("@/components/user-context", () => ({ useUid: () => "aaaaaaaaaaaa" }));
vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useState: (init: unknown) => {
      const k = H.i++;
      H.slots[k] ??= { v: typeof init === "function" ? (init as () => unknown)() : init };
      return [H.slots[k].v, () => {}];
    },
    useRef: (init: unknown) => ({ current: init }),
    useEffect: () => {},
    useLayoutEffect: () => {},
    useTransition: () => [false, (fn: () => Promise<unknown>) => void H.pending.push(fn())],
  };
});
const T = vi.hoisted(() => ({ log: [] as string[], release: null as null | ((r: { ok: boolean; error?: string }) => void) }));
vi.mock("@/lib/toast", () => ({
  toast: {
    success: (m: string, id: string = m) => void T.log.push(`success ${m} #${id}`),
    error: (m: string, id: string = m) => void T.log.push(`error ${m} #${id}`),
    loading: (m: string, id: string) => void T.log.push(`loading ${m} #${id}`),
  },
}));
vi.mock("@/app/(app)/actions", () => {
  const held = (name: string) => () => {
    T.log.push(`action ${name}`);
    return new Promise((r) => (T.release = r));
  };
  return {
    addToQueueAction: held("queue"),
    playFromPlaylistAction: held("play-from"),
    playTrackAction: held("play"),
    removeFromPlaylistAction: held("remove"),
    saveToLikedAction: held("like"),
  };
});
vi.mock("@/components/now-playing-context", () => ({ useNowPlaying: () => ({ playOptimistic: () => {}, refresh: () => {} }) }));
vi.mock("@/lib/np-change", () => ({ playThenShow: (action: () => Promise<unknown>) => action() }));

const { TrackContextMenu } = await import("@/components/track-context-menu");

type El = { type: unknown; props: Record<string, unknown> };
const walk = (n: unknown, out: El[] = []): El[] => {
  if (Array.isArray(n)) n.forEach((c) => walk(c, out));
  else if (n && typeof n === "object" && "props" in n) out.push(n as El);
  if (n && typeof n === "object" && "props" in n) walk((n as El).props.children, out);
  return out;
};
const track = { id: "t1", uri: "spotify:track:t1", title: "Song", artist: "A", albumImage: null, durationMs: 1000 };
const item = (label: string, extra: Record<string, unknown> = {}) => {
  H.i = 0;
  const tree = (TrackContextMenu as (p: unknown) => unknown)({ track, x: 0, y: 0, onClose: () => void T.log.push("close"), ...extra });
  // Item is a component: its props carry the label and the click.
  return walk(tree).find((e) => e.props.label === label)!;
};
const settle = async () => {
  await Promise.all(H.pending.splice(0));
};

beforeEach(() => {
  H.slots = [];
  H.pending = [];
  T.log = [];
  T.release = null;
});
afterEach(() => vi.unstubAllGlobals());

describe("71787-12: a menu action says it is out until it answers", () => {
  it("Add to queue: the loading toast shows before the action answers, and the answer replaces it", async () => {
    (item(copy("SH27")).props.onClick as () => void)();
    expect(T.log).toEqual(["close", `loading ${copy("SH29")} #${copy("SH28")}`, "action queue"]);
    T.release!({ ok: true });
    await settle();
    expect(T.log.at(-1)).toBe(`success ${copy("SH28")} #${copy("SH28")}`);
  });

  it("a refused action replaces the loading toast with its error", async () => {
    (item(copy("SH33")).props.onClick as () => void)();
    expect(T.log[1]).toBe(`loading ${copy("SH35")} #${copy("SH34")}`);
    T.release!({ ok: false, error: "Spotify refused" });
    await settle();
    expect(T.log.at(-1)).toBe(`error Spotify refused #${copy("SH34")}`);
  });

  it.each([
    [copy("SH21"), { withPlay: true }, `loading ${copy("SH23", { title: "Song" })} #${copy("SH22", { title: "Song" })}`],
    [copy("SH24", { name: "Mix" }), { playFrom: [{ id: "p1", name: "Mix" }] }, `loading ${copy("SH26", { name: "Mix" })} #${copy("SH25", { name: "Mix" })}`],
    [copy("SH36"), { removeFrom: { playlistId: "p1", position: 0 } }, `loading ${copy("SH38")} #${copy("SH37")}`],
  ])("%s shows its loading toast at once", (label, extra, want) => {
    (item(label, extra).props.onClick as () => void)();
    expect(T.log[1]).toBe(want);
  });
});
