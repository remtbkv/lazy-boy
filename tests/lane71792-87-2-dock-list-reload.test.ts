// Lane 71792, finding 71787-2: Home's dock read its playlist list once, at mount. A new user whose
// library scan landed after that saw "Loading your playlists…" in every sheet for as long as Home
// stayed open, and anyone's open tab never saw a playlist made since (in Spotify, or by Merge).
// Now DockLoader asks again when a sheet opens on a missing, empty or minute-old list, and when
// PlaylistsSync's cold-start watcher sees the scan land.
//
// The REAL DockLoader and PlaylistsSync run under react-dom against a stub document (neither
// renders an element here: ActionDock is a probe that records its props). Stubbed: the dock data
// action, the router, the uid, fetch.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Props = Record<string, unknown> & { playlists: { id: string }[] };
const S = vi.hoisted(() => ({
  props: null as null | Record<string, unknown>,
  answers: [] as unknown[],
  calls: 0,
  router: { refresh: () => {} },
}));
vi.mock("@/app/(app)/home/dock", () => ({
  ActionDock: (p: Record<string, unknown>) => {
    S.props = p;
    return null;
  },
}));
vi.mock("@/app/(app)/history-actions", () => ({
  dockDataAction: async () => {
    S.calls++;
    const a = S.answers.shift();
    if (a instanceof Error) throw a;
    return a ?? { playlists: [], backupPref: false, syncedAt: null };
  },
}));
vi.mock("next/navigation", () => ({ useRouter: () => S.router }));
vi.mock("@/components/user-context", () => ({ useUid: () => "aaaaaaaaaaaa" }));

const { DockLoader, DOCK_STALE_MS } = await import("@/app/(app)/home/dock-loader");
const { PlaylistsSync } = await import("@/components/playlists-sync");

const list = (...ids: string[]) => ({
  playlists: ids.map((id) => ({ id, name: id, trackCount: 1, image: null, ownerId: "me", mine: true })),
  backupPref: false,
  syncedAt: "2026-12-19T07:00:00.000Z",
});
const props = () => S.props as Props;
const call = (name: string) => act(async () => void (props()[name] as (() => void) | undefined)?.());
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

let root: Root;
let doc: EventTarget & { visibilityState: string };

beforeEach(() => {
  vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ["Date", "setTimeout", "clearTimeout"] });
  S.props = null;
  S.answers = [];
  S.calls = 0;
  doc = Object.defineProperties(new EventTarget(), {
    visibilityState: { value: "visible", writable: true },
    activeElement: { value: null },
    body: { value: null },
  }) as typeof doc;
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { document: doc, HTMLIFrameElement: class {}, addEventListener: () => {}, removeEventListener: () => {} });
  vi.stubGlobal("performance", { ...performance, mark: () => undefined });
  const container = { nodeType: 1, tagName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: doc, textContent: "", addEventListener: () => {}, removeEventListener: () => {} } as unknown as Element;
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const mount = async (el: ReturnType<typeof createElement>) => {
  await act(async () => root.render(el));
  await pass(0);
};

describe("71787-2: DockLoader asks again when a sheet opens on a list it should not trust", () => {
  it("an empty first answer (a new user, scan not landed) is asked again when a sheet opens, and the list arrives", async () => {
    S.answers = [{ playlists: [], backupPref: false, syncedAt: null }, list("p1", "p2")];
    await mount(createElement(DockLoader));
    expect(S.calls).toBe(1);
    expect(props().playlists).toEqual([]);
    await call("onOpen");
    await pass(0);
    expect(S.calls).toBe(2);
    expect(props().playlists.map((p) => p.id)).toEqual(["p1", "p2"]);
  });

  it("a list under a minute old is not asked again; one over a minute old is, and a new playlist shows", async () => {
    S.answers = [list("p1"), list("p1", "merged")];
    await mount(createElement(DockLoader));
    await pass(DOCK_STALE_MS - 1_000);
    await call("onOpen");
    await pass(0);
    expect(S.calls).toBe(1);
    await pass(2_000);
    await call("onOpen");
    await pass(0);
    expect(S.calls).toBe(2);
    expect(props().playlists.map((p) => p.id)).toEqual(["p1", "merged"]);
  });

  it("the cold-start scan landing asks again (onLibraryChanged)", async () => {
    S.answers = [{ playlists: [], backupPref: false, syncedAt: null }, list("p1")];
    await mount(createElement(DockLoader));
    await call("onLibraryChanged");
    await pass(0);
    expect(S.calls).toBe(2);
    expect(props().playlists.map((p) => p.id)).toEqual(["p1"]);
  });

  it("a failed load still shows as failed and Retry asks again", async () => {
    S.answers = [new Error("down"), list("p1")];
    await mount(createElement(DockLoader));
    expect(props().loadFailed).toBe(true);
    await call("onRetry");
    await pass(0);
    expect(S.calls).toBe(2);
    expect(props().loadFailed).toBe(false);
  });
});

describe("71787-2: PlaylistsSync's cold-start watcher calls onRefresh beside router.refresh", () => {
  it("each refresh as the scan lands also reaches onRefresh", async () => {
    const refreshed: string[] = [];
    S.router = { refresh: () => void refreshed.push("router") };
    vi.stubGlobal("fetch", async (url: string) => {
      if (url === "/api/playlists/sync") return Response.json({ ok: true, taskId: "t1" });
      if (url === "/api/tasks/t1") return Response.json({ status: "done", total: 3 });
      return new Response(null, { status: 404 });
    });
    await mount(createElement(PlaylistsSync, { syncedAt: null, onRefresh: () => void refreshed.push("dock") }));
    await pass(10);
    // total > 0 fills the view, and "done" settles the counts: two refreshes, each with the dock's.
    expect(refreshed).toEqual(["router", "dock", "router", "dock"]);
  });
});
