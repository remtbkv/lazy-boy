// Finding 71362-1 (QUEUE.md): the picker rows and Clear in Home's dock are held while any request runs,
// not only Subtract's preview. Landed by lane 71380 from lane 71362's folder, unchanged below this header.
// Lane 71362 (hand mutants of src/app/(app)/home/dock.tsx after e055352a, at 166ac4ba): the picker
// rows say "Held while a request runs, as the confirm is" (dock.tsx:513-515 `disabled={pending}`), and
// e055352a holds Clear (:553) the same way. The tests hold them only during Subtract's preview
// (lane70405-subtract-picks-move-under-preview, lane70753 A16), so these mutants pass every test that
// imports or reads home/dock:
//   D2 :515 `disabled={pending}` to `disabled={pending && sel === "subtract"}`: during a Merge or
//      Resume request the rows stay live and a tap re-picks under the "Working…" button.
//   D3 :553 `disabled={pending}` to `disabled={pending && group === "subtract"}`: Clear stays live
//      during a Merge or Resume request and wipes the picks the request was sent with.
//
// Harness and stubs as in lane70753-dock-subtract-hold-gaps.test.ts (server actions stubbed, no Spotify).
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
    return name in S.answers ? S.answers[name] : dflt;
  };
  return {
    mergeAction: act("merge", { ok: true, count: 3, name: "One + Three" }),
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

/** Open `pill`, tap `picks`, then report the rows and Clear before and while the request is held. */
async function heldDuring(pill: string, picks: string[]) {
  const h = home(ActionDock, { playlists: PLAYLISTS, backupPref: false, syncedAt: null });
  h.pill(pill);
  for (const p of picks) h.press(h.row(p));
  const before = { row: live(h.row("Two")), clear: live(h.clear()) };
  let release!: () => void;
  S.gate = new Promise((r) => (release = r));
  h.press(h.go());
  const during = { row: live(h.row("Two")), clear: live(h.clear()), go: live(h.go()) };
  release();
  await h.settle();
  return { before, during };
}

describe("71362 D2 D3: the picker rows and Clear are held while any request runs", () => {
  it("Merge: held while its request runs", async () => {
    const r = await heldDuring(copy("HM7"), ["One", "Three"]);
    console.log(`71362 D2 D3 Merge: before ${JSON.stringify(r.before)}; during ${JSON.stringify(r.during)}`);
    expect(r.before).toEqual({ row: true, clear: true });
    expect(r.during).toEqual({ row: false, clear: false, go: false });
  });

  it("Resume: held while its request runs", async () => {
    const r = await heldDuring(copy("HM1"), ["One"]);
    console.log(`71362 D2 D3 Resume: before ${JSON.stringify(r.before)}; during ${JSON.stringify(r.during)}`);
    expect(r.before).toEqual({ row: true, clear: true });
    expect(r.during).toEqual({ row: false, clear: false, go: false });
  });
});
