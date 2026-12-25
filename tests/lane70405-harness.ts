// Lane 70405: the hook-slot renderer the dock tests share (extends lane 70174's: one slot list per
// mounted component, so the dock and the sheet or bubble it renders keep their own state; a
// useTransition whose pending flag is true until the action's promise settles; effect cleanups run
// on unmount). The vi.mock calls live in each test file (vitest hoists them per file); this module
// holds the state they read and the renderer.
import { vi } from "vitest";
import { copy } from "./copy-text";

export type Slot ={ kind: string; v?: unknown; set?: (u: unknown) => void; ref?: { current: unknown }; deps?: unknown[]; cleanup?: void | (() => void) };
export type Inst = { slots: Slot[]; i: number; effects: (() => void)[] };
export type El = { type: unknown; props: Record<string, unknown> };

/** Lane 71710: production's dock ends an exit when its transitions have played (dock-motion.ts
 *  exitDone, 2bc26885), not on main's 180/230 ms timers. The dock test files mock exitDone with
 *  this: the exit plays for den.css's --dock-dur (240 ms of fake time) and its callback runs
 *  inside vi.advanceTimersByTime, as main's setTimeout(onClose) did. */
export const EXIT_MS = 240;
export const exitDone = () => ({ then: (cb: () => void) => void setTimeout(cb, EXIT_MS) });

export const track = (k: string) => ({ id: `t-${k}`, uri: `spotify:track:${k}`, title: `Song ${k}`, artist: "Artist", albumImage: null });

export const S = {
  cur: null as Inst | null,
  dirty: false,
  pending: [] as Promise<unknown>[],
  calls: [] as unknown[][],
  answers: {} as Record<string, unknown>,
  gate: null as Promise<void> | null,
  toasts: [] as string[],
  keydown: new Set<(e: { key: string }) => void>(),
};

export function reset() {
  Object.assign(S, { cur: null, dirty: false, pending: [], calls: [], answers: {}, gate: null, toasts: [] });
  S.keydown = new Set();
}

const same = (a?: unknown[], b?: unknown[]) => !!a && !!b && a.length === b.length && a.every((x, k) => Object.is(x, b[k]));

export function hooks(real: typeof import("react")) {
  const useState = (init: unknown) => {
    const r = S.cur!;
    const k = r.i++;
    if (!r.slots[k]) {
      const s: Slot = { kind: "state", v: typeof init === "function" ? (init as () => unknown)() : init };
      s.set = (u: unknown) => {
        const nv = typeof u === "function" ? (u as (p: unknown) => unknown)(s.v) : u;
        if (!Object.is(nv, s.v)) {
          s.v = nv;
          S.dirty = true;
        }
      };
      r.slots[k] = s;
    }
    return [r.slots[k].v, r.slots[k].set];
  };
  const useEffect = (fn: () => void | (() => void), deps?: unknown[]) => {
    const r = S.cur!;
    const k = r.i++;
    const s = r.slots[k];
    if (s && deps && same(s.deps, deps)) return;
    r.slots[k] = { kind: "effect", deps, cleanup: s?.cleanup };
    r.effects.push(() => {
      const slot = r.slots[k];
      if (typeof slot.cleanup === "function") slot.cleanup();
      slot.cleanup = fn();
    });
  };
  return {
    ...real,
    useState,
    useRef: (init: unknown) => {
      const r = S.cur!;
      const k = r.i++;
      r.slots[k] ??= { kind: "ref", ref: { current: init } };
      return r.slots[k].ref;
    },
    useEffect,
    // Lane 71710: production's dock grows its sheet out of the pressed pill in a layout effect
    // (2bc26885); it runs in the same slot order as an effect here.
    useLayoutEffect: useEffect,
    useTransition: () => {
      const [pending, set] = useState(false) as [boolean, (v: boolean) => void];
      const start = (fn: () => Promise<unknown>) => {
        set(true);
        S.pending.push(fn().finally(() => set(false)));
      };
      return [pending, start];
    },
  };
}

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
export const all = (tree: unknown) => {
  const out: El[] = [];
  walk(tree, out);
  return out;
};
/** Every visible string and number under a node, joined (host elements only; components are not
 *  expanded, except production's Labels, which stacks a button's labels and shows one; lane
 *  71710). An element with the `invisible` class adds nothing, as on screen. */
export function text(node: unknown): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  if (typeof node === "object" && "props" in node) {
    const el = node as El;
    if (typeof el.type === "function" && (el.type as { name: string }).name === "Labels") return text((el.type as (p: unknown) => unknown)(el.props));
    if (String(el.props.className ?? "").split(" ").includes("invisible")) return "";
    return text(el.props.children);
  }
  return "";
}
const fnName = (e: El) => (typeof e.type === "function" ? (e.type as { name: string }).name : "");

export function mount(Comp: (p: never) => unknown, props0: unknown) {
  const inst: Inst = { slots: [], i: 0, effects: [] };
  let props = props0;
  let tree: unknown;
  const render = (p?: unknown) => {
    if (p) props = p;
    for (let n = 0; n < 50; n++) {
      const prev = S.cur;
      S.cur = inst;
      inst.i = 0;
      inst.effects = [];
      S.dirty = false;
      try {
        tree = Comp(props as never);
      } finally {
        S.cur = prev;
      }
      const effs = inst.effects;
      inst.effects = [];
      for (const e of effs) e();
      if (!S.dirty) return tree;
    }
    throw new Error("render loop");
  };
  const unmount = () => {
    for (const s of inst.slots) if (s?.kind === "effect" && typeof s.cleanup === "function") s.cleanup();
  };
  render();
  return { tree: () => tree, render, unmount };
}
type Mounted = ReturnType<typeof mount>;

/** ActionDock with the sheet or bubble it renders mounted under it, the way React would. */
export function home(ActionDock: unknown, props: Record<string, unknown>) {
  const dock = mount(ActionDock as never, props);
  const kids: Record<string, Mounted | null> = { ActionSheet: null, QueuePopover: null };
  const sync = () => {
    dock.render();
    for (const name of Object.keys(kids)) {
      const el = all(dock.tree()).find((e) => fnName(e) === name);
      const m = kids[name];
      if (el && !m) kids[name] = mount(el.type as never, el.props);
      else if (el && m) m.render(el.props);
      else if (!el && m) {
        m.unmount();
        kids[name] = null;
      }
    }
  };
  sync();
  const els = (name: "ActionSheet" | "QueuePopover") => (kids[name] ? all(kids[name]!.tree()) : []);
  const pill = (label: string, rect = { left: 300, bottom: 40 }) => {
    const b = all(dock.tree()).find((e) => e.type === "button" && Array.isArray(e.props.children) && (e.props.children as unknown[]).includes(label))!;
    (b.props.onClick as (e: unknown) => void)({ currentTarget: { getBoundingClientRect: () => rect } });
    sync();
  };
  const sheetEls = () => els("ActionSheet");
  const row = (name: string) =>
    sheetEls().find((e) => e.type === "button" && all(e.props.children).some((c) => c.props.children === name));
  const press = (e: El | undefined) => {
    if (!e) throw new Error("no such button");
    (e.props.onClick as () => void)();
    sync();
  };
  const go = () =>
    sheetEls().find((e) => e.type === "button" && typeof e.props.onClick === "function" && ["confirm", "saveDiff"].includes((e.props.onClick as { name: string }).name))!;
  const groupBtn = (g: string) =>
    sheetEls().find((e) => e.type === "button" && Array.isArray(e.props.children) && e.props.children[0] === g);
  const clear = () => sheetEls().find((e) => e.type === "button" && e.props.children === copy("HM14"));
  /** What the row's SelectionBadge draws: its text, or "on"/"off" for the single-pick dot. */
  const badge = (name: string) => {
    const b = all(row(name)!.props.children).find((c) => fnName(c) === "SelectionBadge")!;
    const out = (b.type as (p: unknown) => El)(b.props);
    if (out.props.children !== undefined) return String(text(out));
    return String(out.props.className).includes("bg-[var(--bamboo)]") ? "on" : "off";
  };
  const popEls = () => els("QueuePopover");
  const popSave = () => popEls().find((e) => e.type === "button" && (e.props.onClick as { name?: string })?.name === "save")!;
  const popX = () => popEls().filter((e) => e.type === "button" && e.props["aria-label"] === copy("HM11"));
  const sheetX = () => sheetEls().filter((e) => e.type === "button" && e.props["aria-label"] === copy("HM11"));
  // Lane 71710: renders between the awaits, as React would. Production's confirm awaits the
  // sheet's exit (useLeave), which starts only once the leaving flag has rendered, so awaiting the
  // action before rendering again never returned. An action still waiting on the exit's timer is
  // left running; the next settle after the timers advance picks it up.
  const settle = async () => {
    for (let k = 0; k < 30; k++) {
      sync();
      for (let j = 0; j < 3; j++) await Promise.resolve();
    }
    sync();
  };
  /** Lane 71710: lets the open surface's exit play out, then settles what was waiting on it
   *  (production's confirm toasts after the sheet has left). */
  const finish = async () => {
    await settle();
    vi.advanceTimersByTime(EXIT_MS);
    await settle();
  };
  return {
    dock, sync, pill, row, press, go, groupBtn, clear, badge, settle, finish, sheetEls, popEls, popSave, popX, sheetX,
    sheetOpen: () => !!kids.ActionSheet,
    popOpen: () => !!kids.QueuePopover,
    sheetText: () => text(kids.ActionSheet?.tree()),
    popAnchor: () => all(dock.tree()).find((e) => fnName(e) === "QueuePopover")?.props.anchor,
    key: (k: string) => {
      for (const f of [...S.keydown]) f({ key: k });
      sync();
    },
  };
}

export const PLAYLISTS = [
  { id: "p1", name: "One", trackCount: 10, image: null },
  { id: "p2", name: "Two", trackCount: 20, image: null },
  { id: "p3", name: "Three", trackCount: 30, image: null },
];
