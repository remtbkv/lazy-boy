// Lane 72786's review of fix/72767-menu-touch at d815a978. Red on that head: a finding.
// Lane 72788: the first two describes asserted where placeMenu puts the menu; the fix holds the tap back
// instead, so they now find the same points with placeMenu and tap each one through the guard.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copy } from "./copy-text";

vi.mock("@/app/(app)/actions", () => ({}));
vi.mock("@/app/(app)/friends/actions", () => ({}));
vi.mock("@/components/queue-for-friend", () => ({ QueueForFriend: () => null }));
vi.mock("@/components/now-playing-context", () => ({ useNowPlaying: () => ({}) }));
vi.mock("@/lib/toast", () => ({ toast: { error: () => {} } }));
const { placeMenu } = await import("@/components/track-context-menu");
const { guardSecondTap } = await import("@/lib/touch-hold");

const ITEM = { closest: (s: string) => (s === "[data-den-menu]" ? {} : null) };
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", Object.assign(new EventTarget(), { innerWidth: 390, innerHeight: 844, matchMedia: () => ({ matches: false }) }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const at = { x: 195, y: 330 };
function send(type: string, over: Record<string, unknown> = {}): boolean {
  const ev = new Event(type, { cancelable: true });
  for (const [k, value] of Object.entries({ target: ITEM, clientX: 195, clientY: 330, pointerId: 1, pointerType: "touch", timeStamp: performance.now(), ...over })) Object.defineProperty(ev, k, { value });
  window.dispatchEvent(ev);
  return !ev.defaultPrevented;
}
const wait = (ms: number) => vi.advanceTimersByTime(ms);

// The playlist menu, `rows` tall: 44 px a row and the 10 px of padding and border, 165 px wide.
const H = (rows: number) => rows * 44 + 10;
describe("a late friend list moves the menu under a finger already aimed", () => {
  it.each([[195, 200], [195, 500], [195, 700]])("pressed at %i,%i: the item under a point stays the same item, or the point leaves the menu", (x, y) => {
    const before = ["Play from", copy("SH27"), "Save", "Remove", "Share", "Listen"];
    const after = ["Play from", copy("SH27"), copy("SH30", { name: "Dev" }), copy("SH30", { name: "Nina" }), "Save", "Remove", "Share", "Listen"];
    const a = placeMenu(x, y, 165, H(before.length)), b = placeMenu(x, y, 165, H(after.length));
    const wrong: string[] = [];
    before.forEach((name, i) => {
      const py = a.top + 5 + 44 * i + 22, px = a.left + 80;
      if (px < b.left || px > b.left + 165) return;
      const now = after[Math.floor((py - b.top - 5) / 44)];
      if (now && now !== name) wrong.push(`${name} -> ${now}`);
    });
    // The points where the items did move: a tap aimed before they moved presses nothing.
    let landed = () => {};
    vi.stubGlobal("MutationObserver", class { constructor(cb: () => void) { landed = cb; } observe() {} disconnect() {} });
    const pressed = wrong.filter((_, i) => {
      const off = guardSecondTap({ x, y }, () => {}, { getBoundingClientRect: () => ({}) } as HTMLElement);
      wait(900);
      if (i % 2) send("pointerdown");
      landed();
      wait(60);
      if (!(i % 2)) send("pointerdown");
      wait(40);
      send("pointerup");
      const through = send("click");
      off();
      return through;
    });
    expect(pressed).toEqual([]);
    expect(wrong.length > 0).toBe(y !== 500);
  });
});

describe("where no side fits, the finger rests on an item, and a second tap there up to 600 ms later presses nothing", () => {
  it.each([
    ["390x664 (Safari's bars showing), a long playlist name", 390, 664, 330, H(8)],
    ["320x568, two friends", 320, 568, 190, H(8)],
  ])("%s", (_n, w, h, mw, mh) => {
    Object.assign(window, { innerWidth: w, innerHeight: h });
    const under: number[][] = [];
    for (let y = 100; y < h - 60; y += 10) for (let x = 10; x < w; x += 10) {
      const { left, top } = placeMenu(x, y, mw, mh);
      if (x >= left && x <= left + mw && y >= top && y <= top + mh) under.push([x, y]);
    }
    expect(under.length).toBeGreaterThan(100);
    const pressed = under.filter(([x, y]) => {
      const { left, top } = placeMenu(x, y, mw, mh);
      const off = guardSecondTap({ x, y }, () => {}, { getBoundingClientRect: () => ({ left, top, right: left + mw, bottom: top + mh }) } as HTMLElement);
      wait(550);
      send("pointerdown", { clientX: x, clientY: y });
      wait(40);
      send("pointerup", { clientX: x, clientY: y });
      const through = send("click", { clientX: x, clientY: y });
      off();
      return through;
    });
    expect(pressed).toEqual([]);
  });
});

describe("the guard's bookkeeping", () => {
  it("a hold whose lift sends no click does not eat the next pointerless press (Enter, a screen reader)", () => {
    guardSecondTap(at, () => {});
    wait(600);
    send("pointerup"); // the hold's lift; its click, if any, is taken by holdOpensMenu
    wait(5000);
    expect(send("click")).toBe(true);
  });
  it("Home: the answer lands between a second tap's lift and its click, the new guard still holds it", () => {
    const off = guardSecondTap(at, () => {});
    wait(120);
    send("pointerdown");
    wait(40);
    send("pointerup");
    off(); // IdentityTrackMenu's answer: its guard goes, the menu mounts its own
    guardSecondTap(at, () => {});
    expect(send("click")).toBe(false);
  });
  it("a cancelled touch leaves nothing behind", () => {
    guardSecondTap(at, () => {});
    send("pointerdown");
    send("pointercancel");
    wait(1000);
    send("pointerdown", { pointerId: 2 });
    send("pointerup", { pointerId: 2 });
    expect(send("click")).toBe(true);
  });
});
