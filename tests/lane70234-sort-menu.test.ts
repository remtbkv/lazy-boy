// Lane 70234, finding 70208-8 (lane 70208's hand-mutant audit of the track menus; its sort-menu
// cases ported here). No test imported src/components/sort-menu.tsx, so all eight of its mutants
// survived: a pick re-selecting the current key (sorting dead on every page that uses the menu),
// the wrong key on the trigger, the active mark on every other option, the opposite arrow on the
// trigger or the item, a direction button with no direction, the hover-open click grace inverted,
// and a pick that leaves `selecting` set. Each case below names the mutant it fails on; the control
// case touches none of the mutated lines and stays green on all eight.
//
// The component is called as a function with React's hooks stubbed (the repo has no DOM test
// environment), as in lane7942 and lane8576. useState records each setter call as [index, value];
// useRef records each ref in call order so a test can read or seed it; effects are recorded, not run.
// Real: sort-menu.tsx and the ui primitives it names (only as element types, never rendered).
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ArrowDown, ArrowUp, CheckIcon } from "lucide-react";
import { copy } from "./copy-text";

const state = vi.hoisted(() => ({
  si: 0,
  sets: [] as [number, unknown][],
  refs: [] as { current: unknown }[],
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useEffect: () => {},
    useLayoutEffect: () => {},
    useRef: (v: unknown) => {
      const r = { current: v };
      state.refs.push(r);
      return r;
    },
    useState: (v: unknown) => {
      const i = state.si++;
      return [v, (n: unknown) => void state.sets.push([i, n])];
    },
  };
});

const { SortMenu } = await import("@/components/sort-menu");

type El = { type?: unknown; key?: unknown; props?: Record<string, unknown> & { children?: unknown } };
function findAll(node: unknown, pred: (e: El) => boolean, out: El[] = []): El[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const n of node) findAll(n, pred, out);
    return out;
  }
  const el = node as El;
  if (el.props && pred(el)) out.push(el);
  findAll(el.props?.children, pred, out);
  return out;
}
const find = (node: unknown, pred: (e: El) => boolean) => findAll(node, pred)[0] ?? null;
const hasType = (node: unknown, t: unknown) => findAll(node, (e) => e.type === t).length > 0;

// SortMenu's useRef order: openTimer 0, closeTimer 1, openedAt 2, openedByHover 3, selecting 4,
// triggerWrap 5, openRef 6. useState: open 0.
const OPENED_AT = 2;
const BY_HOVER = 3;
const SELECTING = 4;
const OPTS = [
  { key: "name", label: "Name" },
  { key: "date", label: "Date" },
] as const;

function sortMenu(props: Partial<Parameters<typeof SortMenu<"name" | "date">>[0]> = {}) {
  const picked: string[] = [];
  state.si = 0;
  state.sets = [];
  state.refs = [];
  const el = SortMenu<"name" | "date">({
    value: "date",
    options: OPTS,
    onSelect: (k) => void picked.push(k),
    ...props,
  });
  return { el, picked };
}
const items = (el: unknown) => findAll(el, (e) => e.key === "name" || e.key === "date");
const trigger = (el: unknown) =>
  find(el, (e) => "render" in e.props! && typeof e.props!.onMouseEnter === "function");
const dirButton = (el: unknown) =>
  find(el, (e) => [copy("SH13"), copy("SH14")].includes(String(e.props?.["aria-label"])));
const onOpenChange = (el: unknown) =>
  find(el, (e) => typeof e.props?.onOpenChange === "function")!.props!.onOpenChange as (o: boolean) => void;
const openCalls = () => state.sets.filter(([i]) => i === 0).map(([, v]) => v);

beforeEach(() => {
  vi.useRealTimers();
});

describe("sort-menu.tsx (finding 70208-8)", () => {
  it("control: legacy mode has the Sort by label; split mode drops it and its button calls onToggleDirection", () => {
    const toggle = () => {};
    const legacy = sortMenu({ direction: "asc" }).el;
    expect(find(legacy, (e) => e.props?.children === copy("SH12"))).not.toBeNull();
    const split = sortMenu({ direction: "asc", onToggleDirection: toggle }).el;
    expect(find(split, (e) => e.props?.children === copy("SH12"))).toBeNull();
    expect(dirButton(split)!.props!.onClick).toBe(toggle);
    expect(items(split).map((e) => e.props!.children)).toEqual([
      ["Name", null],
      ["Date", null],
    ]);
  });

  it("M58 (:199 onSelect(o.key)): picking an item selects that item's key", () => {
    const s = sortMenu();
    (items(s.el)[0].props!.onClick as () => void)();
    (items(s.el)[1].props!.onClick as () => void)();
    expect(s.picked).toEqual(["name", "date"]);
  });

  it("M60 (:41 the trigger label): the trigger names the active key, whichever key is active", () => {
    expect((trigger(sortMenu().el)!.props!.children as unknown[])[0]).toBe("Date");
    expect((trigger(sortMenu({ value: "name" }).el)!.props!.children as unknown[])[0]).toBe("Name");
  });

  it("M59 M61 (:193 the active mark, :217 the item arrow): only the active item is marked, with its direction's arrow", () => {
    const [name, date] = items(sortMenu({ direction: "asc" }).el);
    expect(hasType(date, ArrowUp)).toBe(true);
    expect(hasType(date, ArrowDown)).toBe(false);
    expect(hasType(name, ArrowUp) || hasType(name, ArrowDown) || hasType(name, CheckIcon)).toBe(false);
    const [, d2] = items(sortMenu({ direction: "desc" }).el);
    expect(hasType(d2, ArrowDown)).toBe(true);
    expect(hasType(d2, ArrowUp)).toBe(false);
    const [n3, d3] = items(sortMenu().el);
    expect(hasType(d3, CheckIcon)).toBe(true);
    expect(hasType(n3, CheckIcon)).toBe(false);
  });

  it("M54 (:42 the trigger arrow): the trigger's arrow points up for ascending, down for descending", () => {
    const asc = trigger(sortMenu({ direction: "asc" }).el);
    expect(hasType(asc, ArrowUp)).toBe(true);
    expect(hasType(asc, ArrowDown)).toBe(false);
    const desc = trigger(sortMenu({ direction: "desc" }).el);
    expect(hasType(desc, ArrowDown)).toBe(true);
    expect(hasType(desc, ArrowUp)).toBe(false);
  });

  it("M55 (:43 split needs a direction): without one there is no direction button", () => {
    expect(dirButton(sortMenu({ onToggleDirection: () => {} }).el)).toBeNull();
    expect(dirButton(sortMenu({ onToggleDirection: () => {}, direction: "asc" }).el)).not.toBeNull();
  });

  it("M56 (:145 the click grace): a close inside the hover-open grace is swallowed; after it, the close goes through", () => {
    const s = sortMenu();
    state.refs[BY_HOVER].current = true;
    state.refs[OPENED_AT].current = Date.now();
    onOpenChange(s.el)(false);
    expect(openCalls()).toEqual([]);
    state.refs[OPENED_AT].current = Date.now() - 1000;
    onOpenChange(s.el)(false);
    expect(openCalls()).toEqual([false]);
  });

  it("M57 (:139 the pick reset): a pick always closes and is spent, so the next close inside the grace is swallowed", () => {
    const s = sortMenu();
    state.refs[BY_HOVER].current = true;
    state.refs[OPENED_AT].current = Date.now();
    (items(s.el)[0].props!.onClick as () => void)();
    onOpenChange(s.el)(false);
    expect(openCalls()).toEqual([false]);
    expect(state.refs[SELECTING].current).toBe(false);
  });
});
