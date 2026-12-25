// Lane 72788, review 72786 of the phone's song menu:
//   A1 friend rows that land late move the items under a finger: a tap then, and for 400 ms, presses nothing;
//   A2 the open menu arms the guard, once per opening (deleting it, or its deps, left every test green);
//   A3 a menu that lies over the finger holds a slower second tap back too, up to 600 ms;
//   A4 a double tap on an item presses it once and reaches nothing beneath;
//   A5 after a hold, a key presses the item at once.
//
// `window` is a plain EventTarget (the repo has no DOM test environment) and React's hooks run in slots.
// Real: TrackContextMenu, guardSecondTap, holdOpensMenu.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const H = vi.hoisted(() => ({
  slots: [] as { v?: unknown; set?: (u: unknown) => void; ref?: { current: unknown }; deps?: unknown[]; off?: void | (() => void) }[],
  i: 0,
  todo: [] as (() => void)[],
  menu: null as unknown,
}));
vi.mock("react", async (orig) => ({
  ...(await orig<typeof import("react")>()),
  useTransition: () => [false, (fn: () => unknown) => void fn()],
  useEffect: () => {},
  useLayoutEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
    const s = (H.slots[H.i++] ??= {});
    if (s.deps && deps && deps.every((d, k) => Object.is(d, s.deps![k]))) return;
    s.deps = deps;
    H.todo.push(() => {
      s.off?.();
      s.off = fn();
    });
  },
  useRef: () => (H.slots[H.i++] ??= { ref: { current: H.menu } }).ref,
  useState: (v: unknown) => {
    const s = (H.slots[H.i++] ??= { v });
    return [s.v, (s.set ??= (u) => void (s.v = typeof u === "function" ? (u as (p: unknown) => unknown)(s.v) : u))];
  },
}));
vi.mock("@/app/(app)/actions", () => ({}));
vi.mock("@/app/(app)/friends/actions", () => ({}));
vi.mock("@/components/queue-for-friend", () => ({ QueueForFriend: () => null }));
vi.mock("@/components/now-playing-context", () => ({ useNowPlaying: () => ({}) }));
vi.mock("@/lib/toast", () => ({ toast: { error: () => {} } }));
vi.mock("@/components/user-context", () => ({ useUid: () => "aaaaaaaaaaaa" }));

const { TrackContextMenu } = await import("@/components/track-context-menu");
const { guardSecondTap, holdOpensMenu } = await import("@/lib/touch-hold");

const AT = { x: 195, y: 330 };
const FAR = { x: 195, y: 560 };
const ITEM = { closest: () => ({}) };
const PAGE = { closest: () => null };
/** The menu's box: over the finger, or under it. */
const box = (top: number) => ({ getBoundingClientRect: () => ({ left: 110, right: 275, top, bottom: top + 362, width: 165, height: 362 }) }) as unknown as HTMLElement;
let rowsLand: () => void;
let watched: number;
let closed: number;
const close = () => void closed++;

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(H, { slots: [], i: 0, todo: [], menu: box(346) });
  closed = watched = 0;
  rowsLand = () => {};
  vi.stubGlobal("window", Object.assign(new EventTarget(), { innerWidth: 390, innerHeight: 844, matchMedia: () => ({ matches: false }) }));
  vi.stubGlobal(
    "MutationObserver",
    class {
      constructor(cb: () => void) {
        rowsLand = cb;
      }
      observe = (_el: unknown, o: { childList?: boolean }) => void (watched += o.childList ? 1 : 0);
      disconnect = () => void watched--;
    },
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const wait = (ms: number) => vi.advanceTimersByTime(ms);
/** Sends one event; whether it reached its target. */
function send(type: string, target: unknown = ITEM, p = AT, over: Record<string, unknown> = {}): boolean {
  const ev = new Event(type, { cancelable: true });
  const all = { target, clientX: p.x, clientY: p.y, pointerId: 1, pointerType: "touch", detail: 1, timeStamp: performance.now(), ...over };
  for (const [k, value] of Object.entries(all)) Object.defineProperty(ev, k, { value });
  window.dispatchEvent(ev);
  return !ev.defaultPrevented;
}
function tap(target: unknown = ITEM, p = AT, over: Record<string, unknown> = {}): boolean {
  send("pointerdown", target, p, over);
  wait(40);
  send("pointerup", target, p, over);
  return send("click", target, p, over);
}
const enter = () => send("click", ITEM, { x: 0, y: 0 }, { detail: 0, pointerType: "" });

/** One render of the open menu, with the new onClose each render of Home makes. */
function render() {
  H.i = 0;
  TrackContextMenu({ track: { id: "t", title: "Song", uri: "u" }, ...AT, onClose: () => close() } as unknown as Parameters<typeof TrackContextMenu>[0]);
  for (const f of H.todo.splice(0)) f();
}

describe("A2: the open menu arms the guard", () => {
  it("a second tap on an item presses nothing; from 400 ms a tap presses it", () => {
    render();
    wait(90);
    expect(tap(ITEM, FAR)).toBe(false);
    wait(400);
    expect(tap(ITEM, FAR)).toBe(true);
  });

  it("a render of the page does not start its time again", () => {
    render();
    wait(300);
    render();
    wait(150);
    expect(tap(ITEM, FAR)).toBe(true);
  });

  it("it is told of the menu's late rows", () => {
    render();
    expect(watched).toBe(1);
    wait(2000);
    rowsLand();
    expect(tap(ITEM, FAR)).toBe(false);
  });
});

describe("A1: rows that land late", () => {
  const open = () => {
    const off = guardSecondTap(AT, close, box(346));
    wait(2000);
    return off;
  };

  it("a finger already down when they land presses nothing, and the menu stays", () => {
    open();
    send("pointerdown", ITEM, FAR);
    rowsLand();
    wait(900);
    send("pointerup", ITEM, FAR);
    expect(send("click", ITEM, FAR)).toBe(false);
    expect(closed).toBe(0);
  });

  it("nor does one whose click was still to come", () => {
    open();
    send("pointerdown", ITEM, FAR);
    send("pointerup", ITEM, FAR);
    rowsLand();
    expect(send("click", ITEM, FAR)).toBe(false);
  });

  it.each([0, 60, 399])("a tap %i ms after presses nothing, near the opening point too, and the menu stays", (ms) => {
    open();
    rowsLand();
    wait(ms);
    expect(tap(ITEM, { x: AT.x, y: AT.y + 30 })).toBe(false);
    expect(closed).toBe(0);
  });

  it("control: from 400 ms a tap presses the item, a mouse and a key at once, and a tap outside goes to the closers", () => {
    open();
    rowsLand();
    expect(tap(ITEM, FAR, { pointerType: "mouse" })).toBe(true);
    expect(enter()).toBe(true);
    expect(tap(PAGE, FAR)).toBe(true);
    wait(400);
    expect(tap(ITEM, FAR)).toBe(true);
  });

  it("closed, it no longer watches the menu", () => {
    const off = open();
    expect(watched).toBe(1);
    off();
    expect(watched).toBe(0);
  });
});

describe("A3: a menu that lies over the finger", () => {
  it.each([420, 550, 599])("a second tap in the same place %i ms later closes it and presses nothing", (ms) => {
    guardSecondTap(AT, close, box(200));
    wait(ms);
    expect(tap()).toBe(false);
    expect(closed).toBe(1);
  });

  it("control: from 600 ms, elsewhere in the menu, or in a menu clear of the finger, it presses the item", () => {
    guardSecondTap(AT, close, box(200))();
    const at = (ms: number, top: number, p: typeof AT) => {
      const off = guardSecondTap(AT, close, box(top));
      wait(ms);
      const pressed = tap(ITEM, p);
      off();
      wait(1000);
      return pressed;
    };
    expect([at(600, 200, AT), at(450, 200, FAR), at(450, 346, { x: AT.x, y: AT.y + 30 })]).toEqual([true, true, true]);
    expect(closed).toBe(0);
  });
});

describe("A4: a double tap on a menu item", () => {
  const press = () => {
    const off = guardSecondTap(AT, close, box(346));
    wait(1300);
    expect(tap(ITEM, FAR)).toBe(true);
    off(); // the menu closes
    wait(70);
  };

  it("its second tap reaches no row: no mousedown, no click, no double-click", () => {
    press();
    const p = { x: FAR.x + 6, y: FAR.y - 4 };
    send("pointerdown", PAGE, p);
    const got = [send("mousedown", PAGE, p), send("click", PAGE, p), send("dblclick", PAGE, p)];
    expect(got).toEqual([false, false, false]);
  });

  it("control: a tap elsewhere, one after the double tap's time, a mouse and a key go through", () => {
    press();
    expect(tap(PAGE, AT)).toBe(true);
    expect(tap(PAGE, FAR, { pointerType: "mouse" })).toBe(true);
    expect(send("click", PAGE, FAR, { detail: 0 })).toBe(true);
    wait(400);
    expect(tap(PAGE, FAR)).toBe(true);
    expect(send("dblclick", PAGE, FAR)).toBe(true);
  });
});

describe("A5: a key after a hold", () => {
  /** A 500 ms hold on a row, which opens the menu as the finger rests, then its lift. */
  function hold() {
    const row = { closest: () => null, contains: () => true };
    holdOpensMenu({ pointerType: "touch", isPrimary: true, target: row, currentTarget: row, clientX: AT.x, clientY: AT.y } as unknown as Parameters<typeof holdOpensMenu>[0], () =>
      guardSecondTap(AT, close, box(346)),
    );
    wait(800);
    send("pointerup", PAGE);
  }

  it.each([0, 100, 1200])("Enter %i ms after the lift presses the item, though no click came for the hold", (ms) => {
    hold();
    wait(ms);
    expect(enter()).toBe(true);
  });

  it("nor is a click long after the lift, with no press seen, taken for the hold's", () => {
    hold();
    wait(1200);
    expect(send("click")).toBe(true);
  });

  it("control: the hold's own click still presses nothing", () => {
    hold();
    expect(send("click")).toBe(false);
    expect(closed).toBe(0);
  });
});
