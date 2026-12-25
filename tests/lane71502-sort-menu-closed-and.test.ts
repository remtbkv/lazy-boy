// Lane 71502, finding 71379-1 (lane 71379's seeded mutant sample of sort-menu.tsx). Two mutants
// survived the full suite: `useState(true)` for the menu's open state (:55), which opens the sort
// menu over the list on every load of /playlists and every playlist page, and `!==` in the
// split-mode direction button's title (:239), which gives the opposite tooltip. Each case below
// names the mutant it fails on.
//
// Harness as in lane70234-sort-menu.test.ts: the component is called as a function with React's
// hooks stubbed (the repo has no DOM test environment). useState returns its initial value, so the
// element tree's `open` prop is the menu's state on first render; effects do not run.
import { describe, expect, it, vi } from "vitest";
import { copy } from "./copy-text";

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useEffect: () => {},
    useLayoutEffect: () => {},
    useRef: (v: unknown) => ({ current: v }),
    useState: (v: unknown) => [v, () => {}],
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

const OPTS = [
  { key: "name", label: "Name" },
  { key: "date", label: "Date" },
] as const;

function sortMenu(props: Partial<Parameters<typeof SortMenu<"name" | "date">>[0]> = {}) {
  return SortMenu<"name" | "date">({ value: "date", options: OPTS, onSelect: () => {}, ...props });
}
const menuRoot = (el: unknown) => find(el, (e) => typeof e.props?.onOpenChange === "function");
const dirButton = (el: unknown) =>
  find(el, (e) => [copy("SH13"), copy("SH14")].includes(String(e.props?.["aria-label"])));

describe("sort-menu.tsx (finding 71379-1)", () => {
  it("useState(true) at :55: the menu renders closed, in legacy and split mode", () => {
    for (const props of [{}, { direction: "asc" as const }, { direction: "desc" as const, onToggleDirection: () => {} }]) {
      const root = menuRoot(sortMenu(props));
      expect(root).not.toBeNull();
      expect(root!.props!.open).toBe(false);
    }
  });

  it("`!==` at :239: the split-mode direction button's title names the current direction", () => {
    const asc = dirButton(sortMenu({ direction: "asc", onToggleDirection: () => {} }));
    expect(asc!.props!.title).toBe(copy("SH15"));
    const desc = dirButton(sortMenu({ direction: "desc", onToggleDirection: () => {} }));
    expect(desc!.props!.title).toBe(copy("SH16"));
  });
});
