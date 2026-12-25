// Lane 72777 (J3 of the Jan 7, 2027 build list): the songs a Subtract preview keeps are Spotify metadata and
// covers, so each row links its song on Spotify (Developer Policy II.4.2). Known answers on the real dock.tsx,
// rendered by lane70405-harness.ts: one link per kept song, to that song, around its cover (or the blank
// square of a song with no cover), and none in the picker, whose rows are buttons.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLAYLISTS, S, all, home, reset, track, type El } from "./lane70405-harness";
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
  const { S, track } = await import("./lane70405-harness");
  const act = (name: string, dflt: unknown) => async (...a: unknown[]) => {
    S.calls.push([name, ...a]);
    if (S.gate) await S.gate;
    return name in S.answers ? S.answers[name] : dflt;
  };
  return {
    mergeAction: act("merge", { ok: true, count: 3, name: "One + Three", id: "m1" }),
    resumePlaylistAction: act("resume", { ok: true, track: "Song 9", fromTop: false, started: { id: "t9", title: "Song 9", artist: "Artist", durationMs: 200_000 } }),
    startCleanAction: act("clean", { ok: true, name: "One", kept: 7, removed: 3, deduped: 1, taskId: "task-1" }),
    saveQueueAction: act("queue", { ok: true, name: "Queue Dec 11", count: 12 }),
    subtractPreviewAction: act("preview", { ok: true, kept: [track("a"), track("b")], overlap: [track("c")] }),
    saveCompareDiffAction: act("saveDiff", { ok: true, count: 2 }),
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

const links = (els: El[]) => els.filter((e) => e.type === "a");

describe("72777: the dock's kept songs link to Spotify", () => {
  it("one link per kept song, on its cover, named after the song; none in the picker", async () => {
    S.answers.preview = { ok: true, kept: [{ ...track("a"), albumImage: "https://i.scdn.co/image/a" }, track("b")], overlap: [] };
    const h = home(ActionDock, { playlists: PLAYLISTS, backupPref: false, syncedAt: null });
    h.pill("Subtract");
    expect(links(h.sheetEls())).toEqual([]);
    h.press(h.row("Two"));
    h.press(h.groupBtn(copy("HM9")));
    h.press(h.row("Three"));
    h.press(h.go());
    await h.settle();
    const found = links(h.sheetEls());
    expect(found.map((e) => [e.props.href, e.props["aria-label"], e.props.target, e.props.rel])).toEqual([
      ["https://open.spotify.com/track/t-a", copy("SH54", { title: "Song a", artist: "Artist" }), "_blank", "noopener noreferrer"],
      ["https://open.spotify.com/track/t-b", copy("SH54", { title: "Song b", artist: "Artist" }), "_blank", "noopener noreferrer"],
    ]);
    expect(all(found[0].props.children).map((e) => [e.type, e.props.src])).toEqual([["img", "https://i.scdn.co/image/a"]]);
    expect(all(found[1].props.children).map((e) => e.type)).toEqual(["span"]);
  });
});
