// Lane 71641 (findings 71358-1, -2, -3, -4): four things Home's dock sheet shows that no test held at
// 08c881a7, each found by a seeded random mutant of src/app/(app)/home/dock.tsx that passed the full
// suite (lane 71358): the picked row's highlight (:519), the 230 ms glide-down before the sheet
// unmounts (:260), a playlist's cover art versus the grey placeholder (:522), and the scrim's
// den-closing class (:407).
//
// No DOM test environment: the lane 70405 harness (lane70405-harness.ts) calls ActionDock as a
// function with React's hooks stubbed and mounts the sheet it renders under it. The mocks below are
// lane70405-dock-deep-gaps.test.ts's: the six server actions, the now-playing provider, the toast,
// writeCleanActive, PlaylistsSync, window's key listeners and document.body's style. Real: dock.tsx, cn.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXIT_MS, PLAYLISTS, S, all, home, reset } from "./lane70405-harness";
import { copy } from "./copy-text";

vi.mock("react", async (orig) => (await import("./lane70405-harness")).hooks(await orig<typeof import("react")>()) as never);
vi.mock("@/lib/dock-motion", async (orig) => ({ ...(await orig<typeof import("@/lib/dock-motion")>()), exitDone: (await import("./lane70405-harness")).exitDone }));
vi.mock("@/components/user-context", () => ({ useUid: () => "ownerownerow" }));
vi.mock("@/components/now-playing-context", async () => {
  const { S } = await import("./lane70405-harness");
  return {
    useNowPlaying: () => ({
      playOptimistic: (...a: unknown[]) => void S.calls.push(["playOptimistic", ...a]),
      refresh: () => void S.calls.push(["refresh"]),
      holdDuring: async (fn: () => Promise<unknown>) => {
        S.calls.push(["holdDuring"]);
        return fn();
      },
    }),
  };
});
vi.mock("@/components/playlists-sync", () => ({ PlaylistsSync: () => null }));
vi.mock("@/lib/clean-progress", async () => {
  const { S } = await import("./lane70405-harness");
  return { writeCleanActive: (...a: unknown[]) => void S.calls.push(["writeCleanActive", ...a]) };
});
vi.mock("@/lib/toast", async () => {
  const { S } = await import("./lane70405-harness");
  return { toast: { success: (m: string) => void S.toasts.push(`ok: ${m}`), error: (m: string) => void S.toasts.push(`err: ${m}`) } };
});
vi.mock("@/app/(app)/actions", async () => {
  const { S } = await import("./lane70405-harness");
  const act = (name: string, dflt: unknown) => async (...a: unknown[]) => {
    S.calls.push([name, ...a]);
    return name in S.answers ? S.answers[name] : dflt;
  };
  return {
    mergeAction: act("merge", { ok: true, count: 3, name: "One + Three", id: "m1" }),
    resumePlaylistAction: act("resume", { ok: false, error: "unused" }),
    startCleanAction: act("clean", { ok: false, error: "unused" }),
    saveQueueAction: act("queue", { ok: false, error: "unused" }),
    subtractPreviewAction: act("preview", { ok: false, error: "unused" }),
    saveCompareDiffAction: act("saveDiff", { ok: false, error: "unused" }),
  };
});

const { ActionDock } = await import("@/app/(app)/home/dock");

beforeEach(() => {
  reset();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("window", {
    innerWidth: 1200,
    addEventListener: (t: string, f: (e: { key: string }) => void) => void (t === "keydown" && S.keydown.add(f)),
    removeEventListener: (t: string, f: (e: { key: string }) => void) => void (t === "keydown" && S.keydown.delete(f)),
  });
  vi.stubGlobal("document", { body: { style: { overflow: "auto" } } });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const dockProps = (over: Record<string, unknown> = {}) => ({ playlists: PLAYLISTS, backupPref: false, syncedAt: null, ...over });
const cls = (e: { props: Record<string, unknown> } | undefined) => String(e?.props.className);

describe("71641: Home's dock sheet (dock.tsx ActionSheet)", () => {
  it("71358-1: the picked row is filled with bg-white/[0.06] and an unpicked row is not", () => {
    const h = home(ActionDock, dockProps());
    h.pill(copy("HM7"));
    h.press(h.row("One"));
    const one = cls(h.row("One"));
    const two = cls(h.row("Two"));
    console.log(`71358-1: picked One className "${one}"; unpicked Two className "${two}"`);
    expect(one).toContain("bg-white/[0.06]");
    expect(two).not.toContain("bg-white/[0.06]");
    expect(two).toContain("hover:bg-white/[0.03]");
  });

  // Lane 71710: production ends the exit when its transitions have played (dock-motion.ts
  // exitDone, 2bc26885), not on main's 230 ms timer; the harness plays it for EXIT_MS. The case
  // still fails if Escape unmounts the sheet at once or never.
  it("71358-2: after Escape the sheet stays mounted until its exit has played, and unmounts when it has", () => {
    const h = home(ActionDock, dockProps());
    h.pill(copy("HM7"));
    h.key("Escape");
    vi.advanceTimersByTime(EXIT_MS - 1);
    h.sync();
    const at229 = h.sheetOpen();
    vi.advanceTimersByTime(1);
    h.sync();
    console.log(`71358-2: sheet open ${EXIT_MS - 1} ms after Escape ${at229}, at ${EXIT_MS} ms ${h.sheetOpen()}`);
    expect(at229).toBe(true);
    expect(h.sheetOpen()).toBe(false);
  });

  it("71358-3: a row with a cover shows an img of that URL; a row without one shows no img", () => {
    const url = "https://covers.invalid/one.jpg";
    const h = home(ActionDock, dockProps({ playlists: [{ ...PLAYLISTS[0], image: url }, PLAYLISTS[1]] }));
    h.pill(copy("HM3"));
    const imgs = (name: string) => all(h.row(name)!.props.children).filter((e) => e.type === "img");
    const withCover = imgs("One").map((e) => e.props.src);
    const without = imgs("Two").length;
    console.log(`71358-3: img srcs in One's row ${JSON.stringify(withCover)}; imgs in Two's row ${without}`);
    expect(withCover).toEqual([url]);
    expect(without).toBe(0);
  });

  // Lane 71710: production renamed the classes (den-scrim to dock-scrim, den-closing to dock-leaving).
  it("71358-4: the dock-scrim button lacks dock-leaving while the sheet is open and has it after Escape", () => {
    const h = home(ActionDock, dockProps());
    h.pill(copy("HM7"));
    const scrim = () => h.sheetEls().find((e) => e.type === "button" && cls(e).split(" ").includes("dock-scrim"));
    const open = cls(scrim());
    h.key("Escape");
    const closing = cls(scrim());
    console.log(`71358-4: scrim className open "${open}"; after Escape "${closing}"`);
    expect(open.split(" ")).not.toContain("dock-leaving");
    expect(closing.split(" ")).toContain("dock-leaving");
  });
});
