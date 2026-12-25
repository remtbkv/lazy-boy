// Lane 70174 (hand mutants over Home at 10067ca): the pieces of Home below the page component
// that no test held. buildEntries/scopeToDay (den-home.tsx, the search set and its day scope),
// addPlay's From (optimistic-play.ts), the day strip's rungs (day-cards.tsx) and the dock's
// picker and its confirm (dock.tsx). Each case is a mutant the full suite let through.
//
// The repo has no DOM test environment: components are called as functions with React's hooks
// stubbed (lane 70203's style), here with a hook-slot renderer (live useState setters, useRef,
// deps-aware useEffect) so a press re-renders the way React would. Stubbed: the dock's server
// actions (no Spotify), the now-playing provider, the toast, the touch scrubber, PlaylistsSync.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// Imported once, at load: a per-test import of den-home under a loaded machine ran into the 15 s
// test timeout, and a second import then collided with the first's module state.
import { buildEntries, scopeToDay } from "@/app/(app)/home/den-home";
import { addPlay } from "@/lib/optimistic-play";
import { copy } from "./copy-text";

type Slot = { kind: string; v?: unknown; set?: (u: unknown) => void; ref?: { current: unknown }; deps?: unknown[]; cleanup?: void | (() => void) };

const H = vi.hoisted(() => ({
  slots: [] as Slot[],
  i: 0,
  effects: [] as (() => void)[],
  dirty: false,
  phone: false,
  merges: [] as unknown[],
  previews: [] as unknown[],
  preview: { ok: true, kept: [], overlap: [] } as unknown,
  pending: [] as Promise<unknown>[],
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  const same = (a?: unknown[], b?: unknown[]) =>
    !!a && !!b && a.length === b.length && a.every((x, k) => Object.is(x, b[k]));
  const effect = (fn: () => void | (() => void), deps?: unknown[]) => {
    const k = H.i++;
    const s = H.slots[k];
    if (s && deps && same(s.deps, deps)) return;
    H.slots[k] = { kind: "effect", deps, cleanup: s?.cleanup };
    H.effects.push(() => {
      const slot = H.slots[k];
      if (typeof slot.cleanup === "function") slot.cleanup();
      slot.cleanup = fn();
    });
  };
  return {
    ...real,
    useState: (init: unknown) => {
      const k = H.i++;
      if (!H.slots[k]) {
        const s: Slot = { kind: "state", v: typeof init === "function" ? (init as () => unknown)() : init };
        s.set = (u: unknown) => {
          const nv = typeof u === "function" ? (u as (p: unknown) => unknown)(s.v) : u;
          if (!Object.is(nv, s.v)) {
            s.v = nv;
            H.dirty = true;
          }
        };
        H.slots[k] = s;
      }
      return [H.slots[k].v, H.slots[k].set];
    },
    useRef: (init: unknown) => {
      const k = H.i++;
      H.slots[k] ??= { kind: "ref", ref: { current: init } };
      return H.slots[k].ref;
    },
    useEffect: effect,
    // production's dock also calls useLayoutEffect (lane 71710); run like useEffect, as lane70405-harness does
    useLayoutEffect: effect,
    useSyncExternalStore: (_sub: unknown, get: () => unknown) => get(),
    useTransition: () => [false, (fn: () => Promise<unknown>) => void H.pending.push(fn())],
  };
});
vi.mock("@/components/user-context", () => ({ useUid: () => "ownerownerow" }));
vi.mock("@/components/now-playing-context", () => ({
  useNowPlaying: () => ({ playOptimistic: () => {}, refresh: () => {}, holdDuring: (fn: () => unknown) => fn() }),
}));
vi.mock("@/components/touch-scrubber", () => ({ TouchScrubber: () => null }));
vi.mock("@/components/playlists-sync", () => ({ PlaylistsSync: () => null }));
vi.mock("@/lib/clean-progress", () => ({ writeCleanActive: () => {} }));
vi.mock("@/lib/np-change", () => ({ playThenShow: async (fn: () => Promise<unknown>) => fn() }));
vi.mock("@/lib/toast", () => ({ toast: { error: () => {}, success: () => {} } }));
vi.mock("@/app/(app)/actions", () => ({
  mergeAction: async (_uid: string, ids: string[]) => {
    H.merges.push(ids);
    return { ok: true, count: 3, name: "Merged" };
  },
  subtractPreviewAction: async (_uid: string, ...a: unknown[]) => {
    H.previews.push(a);
    return H.preview;
  },
  resumePlaylistAction: async () => ({ ok: false, error: "x" }),
  saveCompareDiffAction: async () => ({ ok: true, count: 0 }),
  saveQueueAction: async () => ({ ok: false, error: "x" }),
  startCleanAction: async () => ({ ok: false, error: "x" }),
}));

type El = { type: unknown; props: Record<string, unknown> };
function walk(node: unknown, out: El[]) {
  if (Array.isArray(node)) {
    for (const n of node) walk(n, out);
    return;
  }
  if (node && typeof node === "object" && "props" in node) {
    out.push(node as El);
    walk((node as El).props.children, out);
  }
}
const all = (tree: unknown) => {
  const out: El[] = [];
  walk(tree, out);
  return out;
};

/** One component as the root of the hook-slot renderer. */
function root<P>(Comp: (p: P) => unknown, props: P) {
  H.slots = [];
  let tree: unknown;
  const render = () => {
    for (let n = 0; n < 50; n++) {
      H.i = 0;
      H.dirty = false;
      H.effects = [];
      tree = Comp(props);
      const effs = H.effects;
      H.effects = [];
      for (const e of effs) e();
      if (!H.dirty) return tree;
    }
    throw new Error("render loop");
  };
  render();
  return {
    tree: () => tree,
    async settle() {
      // Lane 71710: production's confirm awaits the sheet's exit (dock.tsx useLeave), which starts
      // in an effect, so renders run between the microtasks before the pending work is awaited.
      for (let k = 0; k < 30; k++) {
        await Promise.resolve();
        render();
      }
      for (let k = 0; k < 5; k++) {
        await Promise.all(H.pending.splice(0));
        await Promise.resolve();
      }
      render();
    },
    render,
  };
}

beforeEach(() => {
  vi.resetModules();
  Object.assign(H, { slots: [], i: 0, effects: [], dirty: false, phone: false, merges: [], previews: [], pending: [] });
  H.preview = { ok: true, kept: [], overlap: [] };
  vi.stubGlobal("window", {
    matchMedia: () => ({ matches: H.phone, addEventListener: () => {}, removeEventListener: () => {} }),
    addEventListener: () => {},
    removeEventListener: () => {},
    innerWidth: 1200,
  });
  vi.stubGlobal("document", { body: { style: { overflow: "" } } });
});
afterEach(() => vi.unstubAllGlobals());

// ---- den-home.tsx buildEntries / scopeToDay ------------------------------------------------
describe("70174: Home's search set (den-home.tsx buildEntries, scopeToDay)", () => {
  const NY = -300; // EST in December: minutes east of UTC
  const minute = (iso: string) => Date.parse(iso) / 60000;

  it("D01: the library's FIRST song, also played, is one search entry with its plays and playlists", async () => {
    const lib = { images: [], albums: [], playlists: ["Road"], tracks: [["Alpha", "Artist", -1, -1, [0]], ["Beta", "Artist", -1, -1, [0]]] };
    const hist = { images: [], albums: [], sources: [], tracks: [["Alpha", "Artist", -1, -1, 0]], plays: [[0, 100, -1]] };
    const alpha = buildEntries(lib as never, hist as never).filter((e) => e.name === "Alpha");
    console.log(`D01: entries named Alpha = ${alpha.length}, plays ${alpha.map((e) => e.plays.length)}, playlists ${alpha.map((e) => e.playlists.join("+"))}`);
    expect(alpha.length).toBe(1);
    expect(alpha[0].plays.length).toBe(1);
    expect(alpha[0].playlists).toEqual(["Road"]);
  });

  it("D02: slot 0 of the image, album and source tables is a real value", async () => {
    const lib = { images: ["img0"], albums: ["Album0"], playlists: ["Road"], tracks: [["Alpha", "Artist", 0, 0, [0]]] };
    const hist = { images: [], albums: [], sources: ["Mix0"], tracks: [["Alpha", "Artist", -1, -1, 0]], plays: [[0, 100, 0]] };
    const [e] = buildEntries(lib as never, hist as never);
    console.log(`D02: image ${e.image}, album ${e.album}, play source ${e.plays[0].source}`);
    expect([e.image, e.album, e.plays[0].source]).toEqual(["img0", "Album0", "Mix0"]);
  });

  it("D05 D06: a day's scope runs from its local midnight up to, not including, the next", async () => {
    const e = (m: number) => ({ key: "k", name: "n", artist: "a", image: null, album: null, playlists: [], plays: [{ minute: m, source: null }], fn: "n", fa: "a" });
    const scope = scopeToDay("2026-12-08", NY);
    const atMidnight = scope(e(minute("2026-12-08T05:00:00Z"))); // 12:00 AM Dec 8 New York
    const atNextMidnight = scope(e(minute("2026-12-09T05:00:00Z"))); // 12:00 AM Dec 9
    console.log(`D05/D06: midnight in=${!!atMidnight}, next midnight in=${!!atNextMidnight}`);
    expect(atMidnight).not.toBeNull();
    expect(atNextMidnight).toBeNull();
  });
});

// ---- optimistic-play.ts addPlay ---------------------------------------------------------------
describe("70174: a provisional play's From (optimistic-play.ts addPlay)", () => {
  it("O05: the row takes the context of the play just finished, as the server's newest-play rule does", async () => {
    const base = { id: "a1", name: "Song A", artist: "Artist", uri: "", album: null, albumImage: null, durationMs: 1, plays: 1 };
    const rows = [{ ...base, lastPlayed: "2026-12-10T15:00:00.000Z", firstPlayed: "2026-12-10T15:00:00.000Z", source: "Morning" }];
    const next = addPlay(rows, { ...base, lastPlayed: "2026-12-10T17:00:00.000Z", firstPlayed: "2026-12-10T17:00:00.000Z", source: "Evening" });
    console.log(`O05: From after the handoff = ${next[0].source} (want Evening)`);
    expect(next[0].source).toBe("Evening");
  });
});

// ---- day-cards.tsx --------------------------------------------------------------------------
describe("70174: the day strip's rungs (day-cards.tsx)", () => {
  const days = Array.from({ length: 40 }, (_, k) => ({
    day: new Date(Date.UTC(2026, 11, 10 - k)).toISOString().slice(0, 10),
    plays: 5,
    uniqueTracks: 5,
    durationMs: 600_000,
  }));
  async function strip(onExtend: (n: number) => Promise<boolean>) {
    const { DayCards } = await import("@/app/(app)/home/day-cards");
    const r = root(DayCards as never, {
      daily: days,
      selected: days[0].day,
      allTime: { plays: 200, durationMs: 1, since: null },
      tz: 0,
      onSelect: () => {},
      onExtend,
    } as never);
    const cardsShown = () => all(r.tree()).filter((e) => e.type === "button" && "aria-pressed" in e.props).length - 1;
    const chevron = () => all(r.tree()).find((e) => e.type === "button" && typeof e.props["aria-label"] === "string");
    const press = async () => {
      (chevron()!.props.onClick as () => Promise<void>)();
      await r.settle();
      await r.settle();
    };
    return { cardsShown, chevron, press };
  }

  it("C05 C03: desktop opens on 14 cards and the chevron asks for 28", async () => {
    const asked: number[] = [];
    const s = await strip(async (n) => (asked.push(n), true));
    const first = s.cardsShown();
    await s.press();
    console.log(`C05/C03: cards ${first}, chevron asked for ${asked}`);
    expect(first).toBe(14);
    expect(asked).toEqual([28]);
  });

  it("C04: a press whose fetch delivered nothing keeps the rung and the chevron", async () => {
    const s = await strip(async () => false);
    await s.press();
    console.log(`C04: after a failed press: label ${s.chevron()?.props["aria-label"]}`);
    expect(s.chevron()?.props["aria-label"]).toBe(copy("HM48"));
  });

  it("C02: at the last rung (See all) the chevron is gone", async () => {
    const asked: number[] = [];
    const s = await strip(async (n) => (asked.push(n), true));
    await s.press();
    await s.press();
    console.log(`C02: asked ${asked}; chevron after See all = ${s.chevron()?.props["aria-label"] ?? "none"}`);
    expect(asked).toEqual([28, 100000]);
    expect(s.chevron()).toBeUndefined();
  });
});

// ---- dock.tsx ActionSheet -----------------------------------------------------------------------
describe("70174: the dock's picker and confirm (dock.tsx ActionSheet)", () => {
  const PLAYLISTS = [
    { id: "p1", name: "One", trackCount: 10, image: null },
    { id: "p2", name: "Two", trackCount: 10, image: null },
    { id: "p3", name: "Three", trackCount: 10, image: null },
  ];
  async function sheet(label: string) {
    const { ActionDock } = await import("@/app/(app)/home/dock");
    const dock = root(ActionDock as never, { playlists: PLAYLISTS, backupPref: false, syncedAt: null } as never);
    const btn = all(dock.tree()).find((e) => e.type === "button" && Array.isArray(e.props.children) && (e.props.children as unknown[]).includes(label))!;
    (btn.props.onClick as (e: unknown) => void)({ currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }) } }); // production's dock reads the pressed pill's box (dock-motion.ts pointOf)
    dock.render();
    const el = all(dock.tree()).find((e) => typeof e.type === "function" && (e.type as { name: string }).name === "ActionSheet")!;
    const r = root(el.type as never, el.props as never);
    const els = () => all(r.tree());
    const tap = (id: string) => {
      const row = els().find((e) => e.type === "button" && all(e.props.children).some((c) => c.props.children === PLAYLISTS.find((p) => p.id === id)!.name))!;
      (row.props.onClick as () => void)();
      r.render();
    };
    const badge = (id: string) => {
      const row = els().find((e) => e.type === "button" && all(e.props.children).some((c) => c.props.children === PLAYLISTS.find((p) => p.id === id)!.name))!;
      return all(row.props.children).find((c) => typeof c.type === "function" && (c.type as { name: string }).name === "SelectionBadge")!.props as { baseIdx: number; otherIdx: number };
    };
    const group = (g: string) => {
      // production's group button holds [label, count] (lane 71710; main rendered one string)
      const b = els().find((e) => e.type === "button" && Array.isArray(e.props.children) && e.props.children[0] === g)!;
      (b.props.onClick as () => void)();
      r.render();
    };
    const go = () => els().find((e) => e.type === "button" && typeof e.props.onClick === "function" && ["confirm", "saveDiff"].includes((e.props.onClick as { name: string }).name))!;
    return { r, tap, badge, group, go };
  }

  it("K01: Merge with one playlist picked cannot be confirmed", async () => {
    const s = await sheet(copy("HM7"));
    s.tap("p1");
    console.log(`K01: Merge with one pick: disabled=${s.go().props.disabled}`);
    expect(s.go().props.disabled).toBe(true);
  });

  it("K07: Merge sends the playlists in the order they were picked", async () => {
    const s = await sheet(copy("HM7"));
    s.tap("p2");
    s.tap("p1");
    (s.go().props.onClick as () => void)();
    await s.r.settle();
    console.log(`K07: mergeAction got ${JSON.stringify(H.merges)}`);
    expect(H.merges).toEqual([["p2", "p1"]]);
  });

  it("K02: Subtract with only a base picked cannot be confirmed", async () => {
    const s = await sheet(copy("HM9"));
    s.tap("p1");
    console.log(`K02: Subtract with a base only: disabled=${s.go().props.disabled}`);
    expect(s.go().props.disabled).toBe(true);
  });

  it("K03: a playlist tapped into Base leaves Subtract", async () => {
    const s = await sheet(copy("HM9"));
    s.group(copy("CP2"));
    s.tap("p1");
    s.group(copy("CP1"));
    s.tap("p1");
    console.log(`K03: p1 badge ${JSON.stringify(s.badge("p1"))}`);
    expect(s.badge("p1")).toEqual({ action: "subtract", baseIdx: 0, otherIdx: -1 });
  });

  it("K04: a playlist tapped into Subtract leaves Base", async () => {
    const s = await sheet(copy("HM9"));
    s.tap("p1");
    s.group(copy("CP2"));
    s.tap("p1");
    console.log(`K04: p1 badge ${JSON.stringify(s.badge("p1"))}`);
    expect(s.badge("p1")).toEqual({ action: "subtract", baseIdx: -1, otherIdx: 0 });
  });

  it("K06: a preview with nothing left cannot be saved as a playlist", async () => {
    H.preview = { ok: true, kept: [], overlap: [{ id: "t", uri: "u", title: "t", artist: "a", albumImage: null }] };
    const s = await sheet(copy("HM9"));
    s.tap("p1");
    s.group(copy("CP2"));
    s.tap("p2");
    (s.go().props.onClick as () => void)();
    await s.r.settle();
    const save = s.go();
    console.log(`K06: save button ${(save.props.onClick as { name: string }).name} disabled=${save.props.disabled}`);
    expect((save.props.onClick as { name: string }).name).toBe("saveDiff");
    expect(save.props.disabled).toBe(true);
  });
});

// ---- control (lane 70325): what none of the mutants above changes ---------------------------------
describe("70174: control (each piece's path that no mutant above touches)", () => {
  it("a played song past slot 0 joins once, a mid-day play is in its day, a null-context row takes the new From, the strip opens with its chevron, Resume takes one pick", async () => {
    const lib = { images: [], albums: [], playlists: ["Road"], tracks: [["Alpha", "Artist", -1, -1, [0]], ["Beta", "Artist", -1, -1, [0]]] };
    const hist = { images: [], albums: [], sources: [], tracks: [["Beta", "Artist", -1, -1, 0]], plays: [[0, 100, -1]] };
    const beta = buildEntries(lib as never, hist as never).filter((e) => e.name === "Beta");
    expect(beta.map((e) => [e.plays.length, e.image, e.album, e.playlists])).toEqual([[1, null, null, ["Road"]]]);

    const noon = Date.parse("2026-12-08T17:00:00Z") / 60000; // 12:00 PM Dec 8 New York
    const e = { key: "k", name: "n", artist: "a", image: null, album: null, playlists: [], plays: [{ minute: noon, source: null }], fn: "n", fa: "a" };
    expect(scopeToDay("2026-12-08", -300)(e)).not.toBeNull();

    const base = { id: "a1", name: "Song A", artist: "Artist", uri: "", album: null, albumImage: null, durationMs: 1, plays: 1 };
    const rows = [{ ...base, lastPlayed: "2026-12-10T15:00:00.000Z", firstPlayed: "2026-12-10T15:00:00.000Z", source: null }];
    const next = addPlay(rows, { ...base, lastPlayed: "2026-12-10T17:00:00.000Z", firstPlayed: "2026-12-10T17:00:00.000Z", source: "Evening" });
    expect([next[0].plays, next[0].source]).toEqual([2, "Evening"]);

    const { DayCards } = await import("@/app/(app)/home/day-cards");
    const days = Array.from({ length: 3 }, (_, k) => ({ day: `2026-12-1${k}`, plays: 1, uniqueTracks: 1, durationMs: 1 }));
    const strip = root(DayCards as never, { daily: days, selected: days[0].day, allTime: { plays: 3, durationMs: 1, since: null }, tz: 0, onSelect: () => {}, onExtend: async () => true } as never);
    const chevron = all(strip.tree()).find((el) => el.type === "button" && typeof el.props["aria-label"] === "string");
    expect(chevron?.props["aria-label"]).toBe(copy("HM48"));

    const { ActionDock } = await import("@/app/(app)/home/dock");
    const dock = root(ActionDock as never, { playlists: [{ id: "p1", name: "One", trackCount: 10, image: null }], backupPref: false, syncedAt: null } as never);
    const btn = all(dock.tree()).find((el) => el.type === "button" && Array.isArray(el.props.children) && (el.props.children as unknown[]).includes(copy("HM1")))!;
    (btn.props.onClick as (ev: unknown) => void)({ currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }) } }); // production's dock reads the pressed pill's box (dock-motion.ts pointOf)
    dock.render();
    const el = all(dock.tree()).find((x) => typeof x.type === "function" && (x.type as { name: string }).name === "ActionSheet")!;
    const r = root(el.type as never, el.props as never);
    const row = all(r.tree()).find((x) => x.type === "button" && all(x.props.children).some((c) => c.props.children === "One"))!;
    (row.props.onClick as () => void)();
    r.render();
    const go = all(r.tree()).find((x) => x.type === "button" && typeof x.props.onClick === "function" && (x.props.onClick as { name: string }).name === "confirm")!;
    console.log(`control: Beta ${beta.length} entry, noon in scope, From ${next[0].source}, chevron ${chevron?.props["aria-label"]}, Resume disabled=${go.props.disabled}`);
    expect(go.props.disabled).toBe(false);
  });
});
