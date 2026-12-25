// Lane 70753 (hand mutants of src/app/(app)/home/dock.tsx after e055352a, at b8bb3842): the
// Subtract sheet's second request and its refusals. Each case is green at b8bb3842 and red on the
// mutants it names, which passed every test that imports or reads home/dock:
//   A10 :564 `disabled={pending || …}` → `disabled={(pending && !preview) || …}`: Save stays live
//       while its own request runs, so a second tap sends a second saveCompareDiffAction.
//   A11 :567 `{pending` → `{pending && !preview`: the held Save reads "Save 2 songs", not "Working…".
//   A16 :382 a refused preview's `toast.error(r.error)` deleted: the sheet closes with no message,
//       though FEATURES §10 says another account's playlist "shows `FORBIDDEN_PLAYLIST`".
//   A21 :396 a refused save's `else toast.error(r.error)` deleted.
//   A22 :372 and A23 :394 `settleAction(` dropped from the preview and the save: a transport
//       failure (deploy skew, a dropped connection) rejects inside the transition, which in React
//       goes to the error boundary and replaced the whole of Home (home-recovery.ts:9-12), instead
//       of the toast GOTCHAS asks for ("never let a failed request leave a spinner up").
// The refusal cases accept either end state after the hold lifts (the sheet closed, or the picker
// or Save live again), so they do not pin whether a refusal closes the sheet.
//
// Harness and stubs as in lane70405-dock-deep-gaps.test.ts (server actions stubbed, no Spotify).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLAYLISTS, S, home, reset, text } from "./lane70405-harness";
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
    const v = name in S.answers ? S.answers[name] : dflt;
    if (v instanceof Error) throw v; // a transport failure: the server action's promise rejects
    return v;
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
const { FORBIDDEN_PLAYLIST } = await import("@/lib/spotify/messages");
const live = (e: { props: Record<string, unknown> } | undefined) => !!e && !e.props.disabled;
const named = (n: string) => S.calls.filter((c) => c[0] === n);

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

/** Open Subtract with base Two and Three to subtract (nothing pressed yet). */
function picked() {
  const h = home(ActionDock, { playlists: PLAYLISTS, backupPref: false, syncedAt: null });
  h.pill(copy("HM9"));
  h.press(h.row("Two"));
  h.press(h.groupBtn(copy("CP2")));
  h.press(h.row("Three"));
  return h;
}

describe("70753: Subtract's save and refusals (dock.tsx saveDiff, the confirm's subtract branch)", () => {
  it("A10 A11: Save is held and reads Working… while the save runs, and a second tap sends nothing", async () => {
    const h = picked();
    h.press(h.go());
    await h.settle();
    let release!: () => void;
    S.gate = new Promise((r) => (release = r));
    h.press(h.go());
    const held = { disabled: h.go().props.disabled, label: text(h.go().props.children) };
    if (live(h.go())) h.press(h.go()); // a browser fires no click on a disabled button
    release();
    await h.finish();
    console.log(`70753 A10 A11: while saving ${JSON.stringify(held)}; saves ${JSON.stringify(named("saveDiff"))}; toasts ${JSON.stringify(S.toasts)}`);
    expect(held).toEqual({ disabled: true, label: copy("HM13") });
    expect(named("saveDiff")).toEqual([["saveDiff", "ownerownerow", copy("CP9", { base: "Two", others: "Three" }), ["spotify:track:a", "spotify:track:b"]]]);
    expect(S.toasts).toEqual([`ok: ${copy("CP10", { count: 2, name: copy("CP9", { base: "Two", others: "Three" }) })}`]);
  });

  it("A16: a refused preview shows the refusal, and the hold lifts when it lands", async () => {
    S.answers.preview = { ok: false, error: FORBIDDEN_PLAYLIST };
    const h = picked();
    let release!: () => void;
    S.gate = new Promise((r) => (release = r));
    h.press(h.go());
    const during = { row: live(h.row("One")), clear: live(h.clear()), go: live(h.go()) };
    release();
    await h.finish();
    const lifted = !h.sheetOpen() || (live(h.row("One")) && live(h.clear()));
    console.log(`70753 A16: during ${JSON.stringify(during)}; toasts ${JSON.stringify(S.toasts)}; open ${h.sheetOpen()}; lifted ${lifted}`);
    expect(during).toEqual({ row: false, clear: false, go: false });
    expect(S.toasts).toEqual([`err: ${FORBIDDEN_PLAYLIST}`]);
    expect(lifted).toBe(true);
  });

  it("A21: a refused save shows the refusal, and Save is not left held", async () => {
    S.answers.saveDiff = { ok: false, error: copy("CP14") };
    const h = picked();
    h.press(h.go());
    await h.settle();
    h.press(h.go());
    await h.finish();
    const lifted = !h.sheetOpen() || live(h.go());
    console.log(`70753 A21: saves ${named("saveDiff").length}; toasts ${JSON.stringify(S.toasts)}; open ${h.sheetOpen()}; lifted ${lifted}`);
    expect(named("saveDiff").length).toBe(1);
    expect(S.toasts).toEqual([`err: ${copy("CP14")}`]);
    expect(lifted).toBe(true);
  });

  it("A22 A23: a preview or a save whose request fails in transport becomes a toast, and the hold lifts", async () => {
    S.answers.preview = new Error("Server Action not found");
    const h = picked();
    h.press(h.go());
    let threw: unknown = null;
    await h.finish().catch((e) => (threw = e));
    const previewEnd = { threw: threw && String(threw), lifted: !h.sheetOpen() || live(h.row("One")) };

    delete S.answers.preview;
    S.answers.saveDiff = new Error("Failed to fetch");
    const h2 = picked();
    h2.press(h2.go());
    await h2.settle();
    h2.press(h2.go());
    threw = null;
    await h2.finish().catch((e) => (threw = e));
    const saveEnd = { threw: threw && String(threw), lifted: !h2.sheetOpen() || live(h2.go()) };
    console.log(`70753 A22 A23: preview ${JSON.stringify(previewEnd)}; save ${JSON.stringify(saveEnd)}; toasts ${JSON.stringify(S.toasts)}`);
    expect(previewEnd).toEqual({ threw: null, lifted: true });
    expect(saveEnd).toEqual({ threw: null, lifted: true });
    expect(S.toasts).toEqual([`err: ${copy("ER17")}`, `err: ${copy("ER17")}`]);
  });
});
