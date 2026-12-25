// Lane 72784, review 72782 of the phone's song menu: 1 (a double tap's second tap pressed a menu item),
// 3 (the tap that closes the menu also opened Sort or Account) and 4 (Home's double tap on a slow answer
// left the menu open). 2 and the placed menu itself are in lane72782-review.test.ts, 5 in lane72767's.
//
// `window` is a plain EventTarget (the repo has no DOM test environment). Real: guardSecondTap,
// armMenuClosers, placeMenu, IdentityTrackMenu. The same in a browser: the lane's checks.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const H = vi.hoisted(() => ({ effects: [] as (() => void | (() => void))[], shown: [] as unknown[], answer: null as null | ((v: unknown) => void) }));
vi.mock("react", async (orig) => ({
  ...(await orig<typeof import("react")>()),
  useEffect: (fn: () => void) => void H.effects.push(fn),
  useState: (v: unknown) => [v, (u: unknown) => void H.shown.push(u)],
}));
vi.mock("@/app/(app)/actions", () => ({ trackMenuAction: () => new Promise((r) => (H.answer = r)) }));
vi.mock("@/app/(app)/friends/actions", () => ({}));
vi.mock("@/components/user-context", () => ({ useUid: () => "aaaaaaaaaaaa" }));
vi.mock("@/components/queue-for-friend", () => ({ QueueForFriend: () => null }));
vi.mock("@/components/now-playing-context", () => ({ useNowPlaying: () => ({}) }));
vi.mock("@/lib/toast", () => ({ toast: { error: () => {} } }));

const { armMenuClosers, placeMenu } = await import("@/components/track-context-menu");
const { IdentityTrackMenu } = await import("@/components/identity-track-menu");
const { guardSecondTap } = await import("@/lib/touch-hold");

const AT = { x: 250, y: 700 };
const ITEM = { closest: (s: string) => (s === "[data-den-menu]" ? {} : null) };
const PAGE = { closest: () => null };
let hover: boolean;
let closed: number;
const close = () => void closed++;

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(H, { effects: [], shown: [], answer: null });
  hover = false;
  closed = 0;
  vi.stubGlobal("window", Object.assign(new EventTarget(), { innerWidth: 390, innerHeight: 844, matchMedia: () => ({ matches: hover }) }));
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb, 16));
  vi.stubGlobal("cancelAnimationFrame", (h: ReturnType<typeof setTimeout>) => clearTimeout(h));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Sends one event at `p`; whether it reached what it was aimed at. */
function send(type: string, target: unknown = ITEM, p = AT, over: Record<string, unknown> = {}): boolean {
  const ev = new Event(type, { cancelable: true });
  const all = { target, clientX: p.x, clientY: p.y, pointerId: 1, pointerType: "touch", timeStamp: performance.now(), ...over };
  for (const [k, value] of Object.entries(all)) Object.defineProperty(ev, k, { value });
  const stops = [vi.spyOn(ev, "stopPropagation"), vi.spyOn(ev, "stopImmediatePropagation")];
  window.dispatchEvent(ev);
  return !ev.defaultPrevented && stops.every((s) => s.mock.calls.length === 0);
}
const wait = (ms: number) => vi.advanceTimersByTime(ms);
/** A whole touch; whether its click reached the target. */
function tap(target: unknown = ITEM, p = AT, over: Record<string, unknown> = {}): boolean {
  send("pointerdown", target, p, over);
  wait(40);
  send("pointerup", target, p, over);
  return send("click", target, p, over);
}
const far = { x: AT.x, y: AT.y - 200 };

describe("finding 1: what a second tap may press", () => {
  it.each([0, 90, 200, 350, 399])("a tap on an item %i ms after the menu appeared presses nothing", (ms) => {
    guardSecondTap(AT, close);
    wait(ms);
    expect(tap(ITEM, far)).toBe(false);
    expect(closed).toBe(0);
  });

  it("control: from 400 ms a tap presses the item", () => {
    guardSecondTap(AT, close);
    wait(400);
    expect(tap(ITEM, far)).toBe(true);
    expect(tap(ITEM)).toBe(true);
    expect(closed).toBe(0);
  });

  it("a finger that was down before the menu appeared presses nothing, however late it lifts", () => {
    guardSecondTap(AT, close);
    wait(3000);
    send("pointerup");
    expect(send("click", ITEM, far)).toBe(false);
    // Its double tap's time runs from that lift; the tap after it is the user's own.
    wait(300);
    expect(tap(ITEM, far)).toBe(false);
    wait(400);
    expect(tap(ITEM, far)).toBe(true);
  });

  it("a touch the busy page delivers late counts from when it landed", () => {
    guardSecondTap(AT, close);
    const landed = performance.now() - 20;
    wait(900);
    expect(tap(ITEM, far, { timeStamp: landed })).toBe(false);
  });

  it("a second tap back on the opening point closes the menu, on an item or off it", () => {
    guardSecondTap(AT, close);
    expect(tap(ITEM, { x: AT.x + 20, y: AT.y - 10 })).toBe(false);
    expect(closed).toBe(1);
    expect(tap(PAGE)).toBe(false);
    expect(closed).toBe(2);
  });

  it("a mouse, and a click no pointer made (Enter, a screen reader), press at once", () => {
    guardSecondTap(AT, close);
    expect(tap(ITEM, AT, { pointerType: "mouse" })).toBe(true);
    expect(send("click")).toBe(true);
    expect(closed).toBe(0);
  });

  it("disarmed, it takes nothing", () => {
    guardSecondTap(AT, close)();
    expect(tap()).toBe(true);
  });
});

describe("finding 1: where the menu goes", () => {
  const spot = (x: number, y: number, w: number, h: number) => {
    const { left, top } = placeMenu(x, y, w, h);
    const clear = x < left || x > left + w || y < top || y > top + h;
    return { clear, inView: left >= 8 && top >= 8 && left + w <= window.innerWidth - 8 && top + h <= window.innerHeight - 8 };
  };

  it("at 390x844 the owner's menu is clear of every point of the screen, and on the screen", () => {
    const bad: number[][] = [];
    for (let y = 0; y <= 844; y += 4) for (let x = 0; x <= 390; x += 10) {
      const s = spot(x, y, 165, 361);
      if (!s.clear || !s.inView) bad.push([x, y]);
    }
    expect(bad).toEqual([]);
  });

  it("at 320x568 it goes beside a finger with room neither under nor over it", () => {
    Object.assign(window, { innerWidth: 320, innerHeight: 568 });
    for (const [x, y] of [[60, 280], [131, 280], [189, 280], [300, 280]]) expect(spot(x, y, 165, 361)).toEqual({ clear: true, inView: true });
    // No side has room for it here: it stays on the screen, and the guard holds the second tap back.
    expect(spot(160, 280, 165, 361)).toEqual({ clear: false, inView: true });
  });

  it("with a mouse the corner is at the pointer, moved inward at the edges, as before", () => {
    hover = true;
    Object.assign(window, { innerWidth: 1440, innerHeight: 900 });
    expect(placeMenu(500, 300, 200, 300)).toEqual({ left: 500, top: 300 });
    expect(placeMenu(1400, 800, 200, 300)).toEqual({ left: 1232, top: 592 });
  });
});

describe("finding 3: the tap that closes the menu does nothing else", () => {
  it("its mousedown, which Sort and Account open on, stops at the window; one in the menu does not", () => {
    const off = armMenuClosers(close);
    expect(send("mousedown", PAGE)).toBe(false);
    expect(closed).toBe(0); // the click closes it
    expect(send("click", PAGE)).toBe(false);
    expect(closed).toBe(1);
    expect(send("mousedown", ITEM)).toBe(true);
    off();
    expect(send("mousedown", PAGE)).toBe(true);
  });

  it("with a mouse, and before the menu shows, it goes through", () => {
    armMenuClosers(close, false);
    expect(send("mousedown", PAGE)).toBe(true);
    hover = true;
    armMenuClosers(close);
    wait(16);
    expect(send("mousedown", PAGE)).toBe(true);
  });
});

describe("finding 4: a second tap while Home's menu waits for its answer", () => {
  async function open(second: () => boolean) {
    expect(IdentityTrackMenu({ name: "Song", artist: "Artist", ...AT, onClose: close })).toBeNull();
    for (const e of H.effects) e();
    wait(150);
    const reached = second();
    H.answer!({ ok: true, track: {}, playlists: [] });
    await vi.advanceTimersByTimeAsync(0);
    return { reached, closed, opened: H.shown.length > 0 };
  }

  it("back on the row, it closes the menu, reaches no row, and the answer opens nothing", async () => {
    expect(await open(() => tap(PAGE, { x: AT.x + 6, y: AT.y }))).toEqual({ reached: false, closed: 1, opened: false });
  });

  it("control: on another row it closes this one and goes through to that row", async () => {
    expect(await open(() => tap(PAGE, far))).toEqual({ reached: true, closed: 1, opened: false });
  });

  it("control: a tap on the row once the double tap's time is over asks again", async () => {
    expect(await open(() => (wait(400), tap(PAGE)))).toEqual({ reached: true, closed: 1, opened: false });
  });
});
