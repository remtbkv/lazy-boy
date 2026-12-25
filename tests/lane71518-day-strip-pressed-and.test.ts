// Lane 71518 (findings 71379-4 and 71379-5): the day strip's pressed state, its active card style,
// the last-rung chevron label and the chevron's loading state (day-cards.tsx). Each case is a
// mutant lane 71379 found the full suite let through.
//
// The repo has no DOM test environment: DayCards is called as a function with React's hooks
// stubbed by a hook-slot renderer (lane 70174's strip() pattern, live useState setters), so a
// press re-renders the way React would. Stubbed: the touch scrubber.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copy } from "./copy-text";

type Slot = { v?: unknown; set?: (u: unknown) => void; ref?: { current: unknown } };

const H = vi.hoisted(() => ({ slots: [] as Slot[], i: 0, dirty: false }));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useState: (init: unknown) => {
      const k = H.i++;
      if (!H.slots[k]) {
        const s: Slot = { v: typeof init === "function" ? (init as () => unknown)() : init };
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
      H.slots[k] ??= { ref: { current: init } };
      return H.slots[k].ref;
    },
    useSyncExternalStore: (_sub: unknown, get: () => unknown) => get(),
  };
});
vi.mock("@/components/touch-scrubber", () => ({ TouchScrubber: () => null }));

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

const days = Array.from({ length: 40 }, (_, k) => ({
  day: new Date(Date.UTC(2026, 11, 10 - k)).toISOString().slice(0, 10),
  plays: 5,
  uniqueTracks: 5,
  durationMs: 600_000,
}));

async function strip(selected: string, onExtend: (n: number) => Promise<boolean>) {
  const { DayCards } = await import("@/app/(app)/home/day-cards");
  H.slots = [];
  let tree: unknown;
  const render = () => {
    for (let n = 0; n < 50; n++) {
      H.i = 0;
      H.dirty = false;
      tree = (DayCards as (p: unknown) => unknown)({
        daily: days,
        selected,
        allTime: { plays: 200, durationMs: 1, since: null },
        tz: 0,
        onSelect: () => {},
        onExtend,
      });
      if (!H.dirty) return;
    }
    throw new Error("render loop");
  };
  render();
  const settle = async () => {
    for (let k = 0; k < 5; k++) await Promise.resolve();
    render();
  };
  // The card buttons: every button carrying aria-pressed, the All-time card last.
  const cards = () => all(tree).filter((e) => e.type === "button" && "aria-pressed" in e.props);
  const allTime = () => cards().find((e) => all(e.props.children).some((c) => c.props.children === copy("HM45")))!;
  const chevron = () => all(tree).find((e) => e.type === "button" && typeof e.props["aria-label"] === "string");
  const icon = () => all(chevron()!.props.children).find((e) => typeof e.props.className === "string" && (e.props.className as string).includes("size-5"))!;
  const press = () => (chevron()!.props.onClick as () => Promise<void>)();
  return { cards, allTime, chevron, icon, press, render, settle };
}

const ACTIVE = "--bamboo";
const IDLE = "border-border bg-card";

beforeEach(() => {
  vi.resetModules();
  Object.assign(H, { slots: [], i: 0, dirty: false });
  vi.stubGlobal("window", {
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    addEventListener: () => {},
    removeEventListener: () => {},
    innerWidth: 1200,
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("71379-4: the day strip's pressed state and active card style", () => {
  it("a selected day is the only pressed card and the only one with the active border", async () => {
    const s = await strip(days[2].day, async () => true);
    const cards = s.cards();
    const sel = cards.find((e) => (e as unknown as { key: string }).key === days[2].day)!;
    const others = cards.filter((e) => e !== sel);
    console.log(`day selected: pressed ${cards.filter((e) => e.props["aria-pressed"] === true).length} of ${cards.length}`);
    expect(cards.length).toBe(15); // 14 days + All time
    expect(sel.props["aria-pressed"]).toBe(true);
    expect(sel.props.className).toContain(ACTIVE);
    expect(sel.props.className).not.toContain(IDLE);
    for (const e of others) {
      expect(e.props["aria-pressed"]).toBe(false);
      expect(e.props.className).toContain(IDLE);
      expect(e.props.className).not.toContain(ACTIVE);
    }
  });

  it("All time selected: the All-time card alone is pressed and active", async () => {
    const s = await strip("all", async () => true);
    const at = s.allTime();
    const dayCards = s.cards().filter((e) => e !== at);
    console.log(`all selected: All-time pressed ${at.props["aria-pressed"]}, day cards pressed ${dayCards.filter((e) => e.props["aria-pressed"]).length}`);
    expect(at.props["aria-pressed"]).toBe(true);
    expect(at.props.className).toContain(ACTIVE);
    expect(at.props.className).not.toContain(IDLE);
    expect(dayCards.length).toBe(14);
    for (const e of dayCards) {
      expect(e.props["aria-pressed"]).toBe(false);
      expect(e.props.className).toContain(IDLE);
      expect(e.props.className).not.toContain(ACTIVE);
    }
  });
});

describe("71379-4: the last-rung chevron label", () => {
  it("the chevron reads Show more days, then Show all days (label and title) on the rung before everything", async () => {
    const s = await strip(days[0].day, async () => true);
    expect(s.chevron()!.props["aria-label"]).toBe(copy("HM48"));
    expect(s.chevron()!.props.title).toBe(copy("HM48"));
    void s.press();
    await s.settle();
    await s.settle();
    console.log(`after one press: label ${s.chevron()?.props["aria-label"]}, title ${s.chevron()?.props.title}`);
    expect(s.chevron()!.props["aria-label"]).toBe(copy("HM47"));
    expect(s.chevron()!.props.title).toBe(copy("HM47"));
  });
});

describe("71379-5: the chevron's loading state", () => {
  it("while Show more days loads the chevron is disabled and pulsing, and after it resolves it is neither", async () => {
    let resolve!: (v: boolean) => void;
    const s = await strip(days[0].day, () => new Promise<boolean>((r) => (resolve = r)));
    expect(s.chevron()!.props.disabled).toBe(false);
    const done = s.press();
    s.render();
    console.log(`loading: disabled ${s.chevron()!.props.disabled}, icon ${s.icon().props.className}`);
    expect(s.chevron()!.props.disabled).toBe(true);
    expect(s.icon().props.className).toContain("animate-pulse");
    resolve(true);
    await done;
    await s.settle();
    console.log(`loaded: disabled ${s.chevron()!.props.disabled}, icon ${s.icon().props.className}`);
    expect(s.chevron()!.props.disabled).toBe(false);
    expect(s.icon().props.className).not.toContain("animate-pulse");
  });
});
