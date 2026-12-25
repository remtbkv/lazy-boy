// Lane 70405, finding 70405-2 (red at 50cd58b, doc drift): docs/FEATURES.md §10 (Subtract) says
// "the preview recomputes live (debounced) as the selection changes", but the dock computes it once,
// when Subtract is pressed (src/app/(app)/home/dock.tsx:369-379 "Step one: answer the question"),
// and the picker is replaced by the result (:247-249 "the picker becomes the result"), so the
// selection cannot change under a preview. subtractPreviewAction has no other caller in src/.
// The behavior case passes at HEAD; the doc case fails until §10 says what the dock does.
//
// Harness and stubs as in lane70405-dock-deep-gaps.test.ts (server actions stubbed, no Spotify).
import { readFileSync } from "node:fs";
import path from "node:path";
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
vi.mock("@/lib/toast", () => ({ toast: { success: () => {}, error: () => {} } }));
vi.mock("@/app/(app)/actions", async () => {
  const { S, track } = await import("./lane70405-harness");
  const act = (name: string, dflt: unknown) => async (...a: unknown[]) => {
    S.calls.push([name, ...a]);
    return dflt;
  };
  return {
    mergeAction: act("merge", { ok: false, error: "x" }),
    resumePlaylistAction: act("resume", { ok: false, error: "x" }),
    startCleanAction: act("clean", { ok: false, error: "x" }),
    saveQueueAction: act("queue", { ok: false, error: "x" }),
    subtractPreviewAction: act("preview", { ok: true, kept: [track("a")], overlap: [] }),
    saveCompareDiffAction: act("saveDiff", { ok: true, count: 1 }),
  };
});

const { ActionDock } = await import("@/app/(app)/home/dock");
const root = path.resolve(__dirname, "..");
const flat = (s: string) => s.replace(/\s+/g, " ");
function featureSection(n: number): string {
  const raw = readFileSync(path.join(root, "docs/FEATURES.md"), "utf8");
  const start = raw.indexOf(`### ${n}.`);
  const end = raw.indexOf("\n### ", start + 4);
  return flat(raw.slice(start, end < 0 ? undefined : end));
}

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

describe("70405-2: FEATURES §10 describes when the Subtract preview is computed", () => {
  it("the dock asks for the preview only when Subtract is pressed, never as the picks change", async () => {
    const h = home(ActionDock, { playlists: PLAYLISTS, backupPref: false, syncedAt: null });
    h.pill(copy("HM9"));
    h.press(h.row("Two"));
    h.press(h.groupBtn(copy("CP2")));
    h.press(h.row("Three"));
    vi.advanceTimersByTime(5000);
    await h.settle();
    const beforePress = S.calls.filter((c) => c[0] === "preview").length;
    h.press(h.go());
    await h.settle();
    const pickerGone = !h.row("One");
    console.log(`70405-2 behavior: preview calls before the press ${beforePress}, after ${S.calls.filter((c) => c[0] === "preview").length}; picker replaced by the result ${pickerGone}`);
    expect(beforePress).toBe(0);
    expect(S.calls.filter((c) => c[0] === "preview").length).toBe(1);
    expect(pickerGone).toBe(true);
  });

  it("§10 does not promise a preview that recomputes live as the selection changes", () => {
    const s = featureSection(10);
    const claim = s.match(/[^.]*recomputes live[^.]*\./)?.[0] ?? null;
    console.log(`70405-2 doc: FEATURES §10 claim = ${JSON.stringify(claim)}`);
    expect(claim).toBeNull();
  });
});
