// Lane 70405, finding 70405-1 (red at 50cd58b): while Subtract's preview request runs, the picker
// stays live (at 50cd58b, dock.tsx:541-552 Clear and :508-511 the rows carry no `disabled`, only the confirm
// button at :559 does), and the answer is shown and saved under whatever the picks are when it
// lands (:424 `nameOf(picked[0])`, :391 the save name). So a tap or a Clear during the request
// labels the songs of "Two minus Three" as "Two minus Three + One", or as "playlist minus ",
// against docs/FEATURES.md §10 ("save the unique set as a new playlist named "A minus B + C"").
// Either fix passes: hold the picker while the request runs, or keep the names it was sent with.
//
// Harness and stubs as in lane70405-dock-deep-gaps.test.ts (server actions stubbed, no Spotify).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLAYLISTS, S, home, reset } from "./lane70405-harness";
import { copy } from "./copy-text";

vi.mock("react", async (orig) => (await import("./lane70405-harness")).hooks(await orig<typeof import("react")>()) as never);
vi.mock("@/lib/dock-motion", async (orig) => ({ ...(await orig<typeof import("@/lib/dock-motion")>()), exitDone: (await import("./lane70405-harness")).exitDone }));
vi.mock("@/components/user-context", () => ({ useUid: () => "ownerownerow" }));
vi.mock("@/components/now-playing-context", () => ({
  useNowPlaying: () => ({ playOptimistic: () => {}, refresh: () => {}, holdDuring: (fn: () => unknown) => fn() }),
}));
vi.mock("@/components/playlists-sync", () => ({ PlaylistsSync: () => null }));
vi.mock("@/lib/clean-progress", () => ({ writeCleanActive: () => {} }));
vi.mock("@/lib/toast", async () => {
  const { S } = await import("./lane70405-harness");
  return { toast: { success: (m: string) => void S.toasts.push(`ok: ${m}`), error: (m: string) => void S.toasts.push(`err: ${m}`) } };
});
vi.mock("@/app/(app)/actions", async () => {
  const { S, track } = await import("./lane70405-harness");
  const act = (name: string, dflt: unknown) => async (...a: unknown[]) => {
    S.calls.push([name, ...a]);
    if (S.gate) await S.gate;
    return dflt;
  };
  return {
    mergeAction: act("merge", { ok: false, error: "x" }),
    resumePlaylistAction: act("resume", { ok: false, error: "x" }),
    startCleanAction: act("clean", { ok: false, error: "x" }),
    saveQueueAction: act("queue", { ok: false, error: "x" }),
    subtractPreviewAction: act("preview", { ok: true, kept: [track("a"), track("b")], overlap: [track("c")] }),
    saveCompareDiffAction: act("saveDiff", { ok: true, count: 2 }),
  };
});

const { ActionDock } = await import("@/app/(app)/home/dock");
const live = (e: { props: Record<string, unknown> } | undefined) => !!e && !e.props.disabled;

beforeEach(() => {
  reset();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("window", { innerWidth: 1200, addEventListener: () => {}, removeEventListener: () => {} });
  vi.stubGlobal("document", { body: { style: { overflow: "" } } });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Base Two, subtract Three, press Subtract and hold its answer; `during` runs while it is held. */
async function previewWith(during: (h: ReturnType<typeof home>) => string) {
  const h = home(ActionDock, { playlists: PLAYLISTS, backupPref: false, syncedAt: null });
  h.pill(copy("HM9"));
  h.press(h.row("Two"));
  h.press(h.groupBtn(copy("CP2")));
  h.press(h.row("Three"));
  let release!: () => void;
  S.gate = new Promise((r) => (release = r));
  h.press(h.go());
  const did = during(h);
  release();
  await h.settle();
  const header = h.sheetText().split("Song a")[0];
  S.gate = null;
  h.press(h.go());
  await h.settle();
  const sent = S.calls.find((c) => c[0] === "preview");
  const saved = S.calls.find((c) => c[0] === "saveDiff");
  return { did, header, sent, saved };
}

describe("70405-1: Subtract's preview and save keep the picks the request was sent with", () => {
  it("a Clear pressed while the preview runs does not rename the answer", async () => {
    const r = await previewWith((h) => {
      if (!live(h.clear())) return "Clear held";
      h.press(h.clear());
      return "Clear pressed";
    });
    console.log(`70405-1 Clear: ${r.did}; sent ${JSON.stringify(r.sent)}; header ${JSON.stringify(r.header)}; saved ${JSON.stringify(r.saved)}`);
    expect(r.sent).toEqual(["preview", "ownerownerow", "p2", [{ id: "p3", name: "Three" }]]);
    expect(r.header).toContain(copy("CP6", { only: 2, name: "Two", shared: 1 }));
    expect(r.saved?.[2]).toBe(copy("CP9", { base: "Two", others: "Three" }));
  });

  it("a row tapped while the preview runs does not rename the answer", async () => {
    const r = await previewWith((h) => {
      if (!live(h.row("One"))) return "rows held";
      h.press(h.row("One"));
      return "One tapped into Subtract";
    });
    console.log(`70405-1 row: ${r.did}; sent ${JSON.stringify(r.sent)}; header ${JSON.stringify(r.header)}; saved ${JSON.stringify(r.saved)}`);
    expect(r.sent).toEqual(["preview", "ownerownerow", "p2", [{ id: "p3", name: "Three" }]]);
    expect(r.header).toContain(copy("CP6", { only: 2, name: "Two", shared: 1 }));
    expect(r.saved?.[2]).toBe(copy("CP9", { base: "Two", others: "Three" }));
  });

  it("control: with no tap during the request, the preview and the save carry the picks", async () => {
    const r = await previewWith(() => "no tap");
    console.log(`70405-1 control: header ${JSON.stringify(r.header)}; saved ${JSON.stringify(r.saved)}`);
    expect(r.header).toContain(copy("CP6", { only: 2, name: "Two", shared: 1 }));
    expect(r.saved).toEqual(["saveDiff", "ownerownerow", copy("CP9", { base: "Two", others: "Three" }), ["spotify:track:a", "spotify:track:b"]]);
  });

  it("the rows and Clear are live while no request runs (lane 70485, mutants H9 H10)", () => {
    const h = home(ActionDock, { playlists: PLAYLISTS, backupPref: false, syncedAt: null });
    h.pill(copy("HM9"));
    expect(live(h.row("Two"))).toBe(true);
    h.press(h.row("Two"));
    expect(live(h.row("Three"))).toBe(true);
    expect(live(h.clear())).toBe(true);
  });
});
