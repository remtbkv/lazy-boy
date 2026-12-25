// Lane 70405 (a deeper hand-mutant pass over Home's action dock, src/app/(app)/home/dock.tsx, at
// 50cd58b): which server action each pill and sheet starts and with what, the guards against an
// empty pick and a double submit, the sheet's and the bubble's open, close and reset, and the
// toast each answer shows. Lane 70174 held the picker's readiness and the Merge order (K01-K07);
// every case here is a mutant that passed every test reaching dock.tsx at 50cd58b.
//
// No DOM test environment: ActionDock is called as a function with React's hooks stubbed by the
// hook-slot renderer in lane70405-harness.ts, and the sheet or bubble it renders is mounted under
// it. Stubbed: the six server actions (no Spotify, no store), the now-playing provider, the toast,
// writeCleanActive, PlaylistsSync, window's key listeners and document.body's style. Real:
// dock.tsx, playThenShow (np-change.ts), settleAction (home-recovery.ts), cn.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXIT_MS, PLAYLISTS, S, home, reset, text, track } from "./lane70405-harness";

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
    saveQueueAction: act("queue", { ok: true, name: "Saved queue — Dec 11", count: 12 }),
    subtractPreviewAction: act("preview", { ok: true, kept: [track("a"), track("b")], overlap: [track("c")] }),
    saveCompareDiffAction: act("saveDiff", { ok: true, count: 2 }),
  };
});

const { ActionDock } = await import("@/app/(app)/home/dock");
const named = (n: string) => S.calls.filter((c) => c[0] === n);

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

describe("70405: the pills (dock.tsx ActionDock)", () => {
  it("N01 N02: Save queue opens its bubble under the pill, kept on screen, and never a sheet", async () => {
    const h = home(ActionDock, dockProps());
    h.pill("Save queue", { left: 300, bottom: 40 });
    const mid = h.popAnchor();
    const sheet = h.sheetOpen();
    h.press(h.popX()[1]);
    vi.advanceTimersByTime(EXIT_MS);
    h.sync();
    h.pill("Save queue", { left: -40, bottom: 40 });
    const left = h.popAnchor();
    h.press(h.popX()[1]);
    vi.advanceTimersByTime(EXIT_MS);
    h.sync();
    h.pill("Save queue", { left: 1100, bottom: 40 });
    const right = h.popAnchor();
    console.log(`N01 N02: anchors ${JSON.stringify([mid, left, right])}, sheet open=${sheet}`);
    expect([mid, left, right]).toMatchObject([{ left: 300, top: 48 }, { left: 8, top: 48 }, { left: 982, top: 48 }]);
    expect(sheet).toBe(false);
  });

  it("N03: opening a sheet after a failed library load retries it; after a good load it does not", async () => {
    let retries = 0;
    const bad = home(ActionDock, dockProps({ playlists: [], loadFailed: true, onRetry: () => retries++ }));
    bad.pill("Merge");
    const afterBad = retries;
    const good = home(ActionDock, dockProps({ onRetry: () => retries++ }));
    good.pill("Merge");
    console.log(`N03: retries after opening with a failed load ${afterBad}, after a good one ${retries}`);
    expect([afterBad, retries]).toEqual([1, 1]);
  });
});

describe("70405: Merge (dock.tsx ActionSheet)", () => {
  it("N04 N16 N41 N45: each pick is numbered in click order, a second tap unpicks, and Merge sends what is left", async () => {
    const h = home(ActionDock, dockProps());
    h.pill("Merge");
    h.press(h.row("One"));
    h.press(h.row("Three"));
    h.press(h.row("Two"));
    h.press(h.row("Three"));
    const badges = ["One", "Two", "Three"].map(h.badge);
    const pressed = ["One", "Two", "Three"].map((n) => h.row(n)!.props["aria-pressed"]);
    h.press(h.go());
    await h.settle();
    console.log(`N04 N16 N41 N45: badges ${badges}, pressed ${pressed}, merge calls ${JSON.stringify(named("merge"))}`);
    expect(badges).toEqual(["1", "2", "off"]);
    expect(pressed).toEqual([true, true, false]);
    expect(named("merge")).toEqual([["merge", "ownerownerow", ["p1", "p2"]]]);
  });

  it("N44 N30 N34 N06 N14: Merge is one request with the button held, its toast, then the sheet closes and the page scrolls again", async () => {
    const h = home(ActionDock, dockProps());
    h.pill("Merge");
    const locked = document.body.style.overflow;
    h.press(h.row("One"));
    h.press(h.row("Three"));
    let release!: () => void;
    S.gate = new Promise((r) => (release = r));
    h.press(h.go());
    const held = { disabled: h.go().props.disabled, label: text(h.go().props.children) };
    release();
    await h.settle();
    const openBefore = h.sheetOpen();
    await h.finish();
    console.log(`N44 N30 N34 N06 N14: while running ${JSON.stringify(held)}; toasts ${JSON.stringify(S.toasts)}; open before 230 ms ${openBefore}, after ${h.sheetOpen()}; overflow ${locked} -> ${document.body.style.overflow}`);
    expect(held).toEqual({ disabled: true, label: "Working…" });
    expect(named("merge").length).toBe(1);
    expect(S.toasts).toEqual(['ok: Merged 3 songs into “One + Three”']);
    expect(locked).toBe("hidden");
    expect([openBefore, h.sheetOpen()]).toEqual([true, false]);
    expect(document.body.style.overflow).toBe("auto");
  });

  it("N30: a refused Merge shows the refusal, not a success", async () => {
    S.answers.merge = { ok: false, error: "A merge of these playlists is already running." };
    const h = home(ActionDock, dockProps());
    h.pill("Merge");
    h.press(h.row("One"));
    h.press(h.row("Two"));
    h.press(h.go());
    await h.finish();
    console.log(`N30: toasts ${JSON.stringify(S.toasts)}`);
    expect(S.toasts).toEqual(["err: A merge of these playlists is already running."]);
  });

  it("N13: Escape then the X on a closing sheet do not close the next sheet opened right after", async () => {
    const h = home(ActionDock, dockProps());
    h.pill("Merge");
    h.key("Escape");
    vi.advanceTimersByTime(100);
    h.press(h.sheetX()[1]);
    vi.advanceTimersByTime(EXIT_MS - 100);
    h.sync();
    const closed = !h.sheetOpen();
    h.pill("Clean");
    vi.advanceTimersByTime(150);
    h.sync();
    console.log(`N13: first sheet closed at 230 ms ${closed}; Clean sheet open 150 ms after it opened ${h.sheetOpen()}`);
    expect(closed).toBe(true);
    expect(h.sheetOpen()).toBe(true);
  });
});

describe("70405: Save queue's bubble (dock.tsx QueuePopover)", () => {
  it("N08 N09 N12 N10 N11 N05: another key leaves it, the save holds the polls, runs once, toasts and closes", async () => {
    const h = home(ActionDock, dockProps());
    h.pill("Save queue");
    h.key("a");
    vi.advanceTimersByTime(500);
    h.sync();
    const afterKey = h.popOpen();
    let release!: () => void;
    S.gate = new Promise((r) => (release = r));
    h.press(h.popSave());
    const held = { disabled: h.popSave().props.disabled, label: text(h.popSave().props.children) };
    release();
    await h.settle();
    await h.finish();
    console.log(`N08 N09 N12 N10 N11 N05: open after "a" ${afterKey}; calls ${JSON.stringify(S.calls)}; while running ${JSON.stringify(held)}; toasts ${JSON.stringify(S.toasts)}; open after ${h.popOpen()}`);
    expect(afterKey).toBe(true);
    expect(S.calls).toEqual([["holdDuring"], ["queue", "ownerownerow"]]);
    expect(held).toEqual({ disabled: true, label: "Saving…" });
    expect(S.toasts).toEqual(['ok: Saved to “Saved queue — Dec 11”']);
    expect(h.popOpen()).toBe(false);
  });

  it("N10: a refused Save queue shows the refusal", async () => {
    S.answers.queue = { ok: false, error: "Save queue is already running." };
    const h = home(ActionDock, dockProps());
    h.pill("Save queue");
    h.press(h.popSave());
    await h.finish();
    console.log(`N10: toasts ${JSON.stringify(S.toasts)}`);
    expect(S.toasts).toEqual(["err: Save queue is already running."]);
  });

  it("N07: two taps on a closing bubble do not close the bubble reopened right after", async () => {
    const h = home(ActionDock, dockProps());
    h.pill("Save queue");
    h.press(h.popX()[1]);
    vi.advanceTimersByTime(100);
    h.press(h.popX()[0]);
    vi.advanceTimersByTime(EXIT_MS - 100);
    h.sync();
    const closed = !h.popOpen();
    h.pill("Save queue");
    vi.advanceTimersByTime(120);
    h.sync();
    console.log(`N07: closed at 180 ms ${closed}; reopened bubble open 120 ms later ${h.popOpen()}`);
    expect(closed).toBe(true);
    expect(h.popOpen()).toBe(true);
  });

  it("N08: Escape closes it", async () => {
    const h = home(ActionDock, dockProps());
    h.pill("Save queue");
    h.key("Escape");
    vi.advanceTimersByTime(EXIT_MS);
    h.sync();
    expect(h.popOpen()).toBe(false);
  });
});

describe("70405: Resume and Clean (one pick)", () => {
  it("N20 N15 N22 N23 N24: Resume needs one pick, a second tap unpicks it, and the started song goes to the bar", async () => {
    const h = home(ActionDock, dockProps());
    h.pill("Resume");
    const empty = h.go().props.disabled;
    h.press(h.row("Two"));
    h.press(h.row("Two"));
    const unpicked = h.go().props.disabled;
    h.press(h.row("Two"));
    h.press(h.row("One"));
    const dots = ["One", "Two"].map(h.badge);
    h.press(h.go());
    await h.finish();
    const opt = named("playOptimistic").map((c) => c.slice(1, 3));
    console.log(`N20 N15 N22 N23 N24: disabled empty ${empty}, after unpick ${unpicked}; dots ${dots}; calls ${JSON.stringify(S.calls.map((c) => c[0]))}; toasts ${JSON.stringify(S.toasts)}`);
    expect([empty, unpicked]).toEqual([true, true]);
    expect(dots).toEqual(["on", "off"]);
    expect(named("resume")).toEqual([["resume", "ownerownerow", "p1"]]);
    expect(opt).toEqual([[{ id: "t9", title: "Song 9", artist: "Artist", albumImage: null }, 200_000]]);
    expect(named("refresh").length).toBe(1);
    expect(S.toasts).toEqual(['ok: Resuming “One”']);
  });

  it("N23 N24: a refused Resume shows the refusal and puts nothing on the bar", async () => {
    S.answers.resume = { ok: false, error: "No active device." };
    const h = home(ActionDock, dockProps());
    h.pill("Resume");
    h.press(h.row("One"));
    h.press(h.go());
    await h.finish();
    console.log(`N23 N24 refused: calls ${JSON.stringify(S.calls.map((c) => c[0]))}; toasts ${JSON.stringify(S.toasts)}`);
    expect(S.calls.map((c) => c[0])).toEqual(["resume"]);
    expect(S.toasts).toEqual(["err: No active device."]);
  });

  it("N25 N27 N28 N29: Clean sends the backup preference, hands its task to the watcher and says what it did", async () => {
    const h = home(ActionDock, dockProps({ backupPref: true }));
    h.pill("Clean");
    h.press(h.row("One"));
    h.press(h.go());
    await h.finish();
    S.answers.clean = { ok: true, name: "One", kept: 7, removed: 3, deduped: 2, taskId: "task-2" };
    const h2 = home(ActionDock, dockProps({ backupPref: false }));
    h2.pill("Clean");
    h2.press(h2.row("Two"));
    h2.press(h2.go());
    await h2.finish();
    S.answers.clean = { ok: true, name: "Three", kept: 30, removed: 0, unique: true };
    const h3 = home(ActionDock, dockProps());
    h3.pill("Clean");
    h3.press(h3.row("Three"));
    h3.press(h3.go());
    await h3.finish();
    console.log(`N25 N27 N28 N29: calls ${JSON.stringify(S.calls)}; toasts ${JSON.stringify(S.toasts)}`);
    expect(named("clean")).toEqual([["clean", "ownerownerow", "p1", true], ["clean", "ownerownerow", "p2", false], ["clean", "ownerownerow", "p3", false]]);
    expect(named("writeCleanActive").map((c) => c.slice(0, 3))).toEqual([
      ["writeCleanActive", "ownerownerow", { taskId: "task-1", playlistId: "p1" }],
      ["writeCleanActive", "ownerownerow", { taskId: "task-2", playlistId: "p2" }],
    ]);
    expect(S.toasts).toEqual([
      'ok: Cleaning “One” — 3 already-saved removed, 7 kept, 1 duplicate copy collapsed',
      'ok: Cleaning “One” — 3 already-saved removed, 7 kept, 2 duplicate copies collapsed',
      'ok: “Three” — nothing to strip, every song is new',
    ]);
  });

  it("N26: a refused Clean shows only the refusal and hands nothing to the watcher", async () => {
    S.answers.clean = { ok: false, error: "A clean of this playlist is already running." };
    const h = home(ActionDock, dockProps());
    h.pill("Clean");
    h.press(h.row("One"));
    h.press(h.go());
    await h.finish();
    console.log(`N26: calls ${JSON.stringify(S.calls)}; toasts ${JSON.stringify(S.toasts)}`);
    expect(named("writeCleanActive")).toEqual([]);
    expect(S.toasts).toEqual(["err: A clean of this playlist is already running."]);
  });
});

describe("70405: Subtract (two groups, a preview, then the save)", () => {
  it("N17 N47 N19 N18 N45 N46 N41: Base holds one, the toggle switches groups, Subtract keeps tap order, a second tap unpicks", async () => {
    const h = home(ActionDock, dockProps());
    h.pill("Subtract");
    const startOn = h.groupBtn("Base")!.props["aria-pressed"];
    h.press(h.row("One"));
    h.press(h.row("Two"));
    const baseOnly = { one: h.badge("One"), two: h.badge("Two"), label: text(h.groupBtn("Base")!.props.children) };
    console.log(`N17: after tapping One then Two into Base ${JSON.stringify(baseOnly)}`);
    expect(baseOnly).toEqual({ one: "off", two: "B", label: "Base · 1" });
    h.press(h.groupBtn("Subtract"));
    const toggled = h.groupBtn("Subtract")!.props["aria-pressed"];
    h.press(h.row("Three"));
    h.press(h.row("One"));
    const mid = { badges: ["One", "Two", "Three"].map(h.badge), labels: [text(h.groupBtn("Base")!.props.children), text(h.groupBtn("Subtract")!.props.children)], basePressed: h.row("Two")!.props["aria-pressed"] };
    h.press(h.row("One"));
    const end = { badges: ["One", "Two", "Three"].map(h.badge), labels: [text(h.groupBtn("Base")!.props.children), text(h.groupBtn("Subtract")!.props.children)] };
    console.log(`N17 N47 N19 N18 N45 N46 N41: Base on at start ${startOn}, Subtract on after its press ${toggled}; mid ${JSON.stringify(mid)}; after re-tap ${JSON.stringify(end)}`);
    expect([startOn, toggled]).toEqual([true, true]);
    expect(mid).toEqual({ badges: ["S2", "B", "S1"], labels: ["Base · 1", "Subtract · 2"], basePressed: true });
    expect(end).toEqual({ badges: ["off", "B", "S1"], labels: ["Base · 1", "Subtract · 1"] });
  });

  it("N42 N43: Clear shows once either group holds a pick, and puts the toggle back on Base", async () => {
    const h = home(ActionDock, dockProps());
    h.pill("Subtract");
    const before = !!h.clear();
    h.press(h.groupBtn("Subtract"));
    h.press(h.row("Three"));
    const shown = !!h.clear();
    h.press(h.clear());
    const after = { base: h.groupBtn("Base")!.props["aria-pressed"], labels: [text(h.groupBtn("Base")!.props.children), text(h.groupBtn("Subtract")!.props.children)], clear: !!h.clear() };
    console.log(`N42 N43: Clear before ${before}, with only a Subtract pick ${shown}; after Clear ${JSON.stringify(after)}`);
    expect([before, shown]).toEqual([false, true]);
    expect(after).toEqual({ base: true, labels: ["Base", "Subtract"], clear: false });
  });

  it("N31 N32 N33 N38 N39 N36 N37: the preview asks for base minus the others, stays open on the answer, and saves the songs only in the base", async () => {
    const h = home(ActionDock, dockProps());
    h.pill("Subtract");
    h.press(h.row("Two"));
    h.press(h.groupBtn("Subtract"));
    h.press(h.row("Three"));
    h.press(h.row("One"));
    h.press(h.go());
    await h.settle();
    vi.advanceTimersByTime(1000);
    h.sync();
    const shown = { open: h.sheetOpen(), text: h.sheetText(), save: text(h.go().props.children), disabled: h.go().props.disabled };
    h.press(h.go());
    await h.settle();
    await h.finish();
    console.log(`N31 N32 N33 N38 N39 N36 N37: preview call ${JSON.stringify(named("preview"))}; shown ${JSON.stringify(shown)}; save ${JSON.stringify(named("saveDiff"))}; toasts ${JSON.stringify(S.toasts)}; open after ${h.sheetOpen()}`);
    expect(named("preview")).toEqual([["preview", "ownerownerow", "p2", [{ id: "p3", name: "Three" }, { id: "p1", name: "One" }]]]);
    expect(shown.open).toBe(true);
    expect(shown.text).toContain('2 only in “Two” · 1 shared');
    expect(shown.text).toContain("Song a");
    expect(shown.text).not.toContain("Song c");
    expect(shown.text).not.toContain("Every song is already in the playlists you subtracted.");
    expect([shown.save, shown.disabled]).toEqual(["Save 2 songs", false]);
    expect(named("saveDiff")).toEqual([["saveDiff", "ownerownerow", "Two minus Three + One", ["spotify:track:a", "spotify:track:b"]]]);
    expect(S.toasts).toEqual(['ok: Saved 2 songs to “Two minus Three + One”']);
    expect(h.sheetOpen()).toBe(false);
  });

  it("N39: a preview with nothing left says so", async () => {
    S.answers.preview = { ok: true, kept: [], overlap: [track("c")] };
    const h = home(ActionDock, dockProps());
    h.pill("Subtract");
    h.press(h.row("Two"));
    h.press(h.groupBtn("Subtract"));
    h.press(h.row("Three"));
    h.press(h.go());
    await h.settle();
    console.log(`N39: ${h.sheetText()}`);
    expect(h.sheetText()).toContain("Every song is already in the playlists you subtracted.");
  });
});

describe("70405: an empty library in the sheet", () => {
  it("N40: a failed load offers Retry, a load still running says Loading", async () => {
    let retries = 0;
    const bad = home(ActionDock, dockProps({ playlists: [], loadFailed: true, onRetry: () => retries++ }));
    bad.pill("Merge");
    const badText = bad.sheetText();
    const retry = bad.sheetEls().find((e) => e.type === "button" && e.props.children === "Retry");
    const loading = home(ActionDock, dockProps({ playlists: [] }));
    loading.pill("Merge");
    console.log(`N40: failed load: ${badText}; still loading: ${loading.sheetText()}`);
    expect(badText).toContain("load your playlists.");
    expect(badText).not.toContain("Loading your playlists");
    expect(retry).toBeDefined();
    (retry!.props.onClick as () => void)();
    expect(retries).toBe(2); // the open's retry (N03) and this press
    expect(loading.sheetText()).toContain("Loading your playlists…");
    expect(loading.sheetText()).not.toContain("load your playlists.");
  });
});
