import type { PointerEvent as ReactPointerEvent } from "react";

// A half-second touch hold on a song row opens its menu. iOS Safari never sends `contextmenu`
// (WebKit bug 213953), so there the rows' onContextMenu alone opened nothing, and the menu holds a
// row's only link to Spotify (RULED.md B2, lane 72767). A mouse keeps its right-click.
const HOLD_MS = 500;
const MOVE_PX = 10;
const MENU_EVENT_MS = 700;

/** A row's onPointerDown: calls `open` with the pressed point once a touch has stayed there for
 *  HOLD_MS. A lift, a move past MOVE_PX, a scroll, a second finger or the browser's own contextmenu
 *  (Android's, when it comes first: the row's onContextMenu answers it) ends the press. A press on a
 *  clipped title never starts one: that hold scrolls the title (HoldTitle, den-home.tsx). */
export function holdOpensMenu(e: ReactPointerEvent<HTMLElement>, open: (x: number, y: number) => void): void {
  if (e.pointerType !== "touch" || !e.isPrimary) return;
  const title = (e.target as Element).closest(".den-marquee");
  if (title && title.scrollWidth - title.clientWidth > 1) return;

  const { clientX: x, clientY: y, currentTarget: row } = e;
  const press = new AbortController();
  const timer = setTimeout(() => {
    press.abort();
    swallowRest(row);
    open(x, y);
  }, HOLD_MS);
  const cancel = () => {
    clearTimeout(timer);
    press.abort();
  };
  const opts = { capture: true, signal: press.signal };
  window.addEventListener(
    "pointermove",
    (m) => {
      if (Math.hypot(m.clientX - x, m.clientY - y) > MOVE_PX) cancel();
    },
    opts,
  );
  for (const type of ["pointerup", "pointercancel", "pointerdown", "scroll", "contextmenu"]) {
    window.addEventListener(type, cancel, opts);
  }
}

// A touch's click follows its lift within this. A click later than that, or one with no press behind it
// (`detail` 0: Enter, a script, some screen readers), is not that touch's.
const CLICK_MS = 400;

// What the browser still sends for the hold that opened the menu: Android's contextmenu on the row,
// and the click when the finger lifts, which would toggle the row, close the menu (armMenuClosers)
// or press the menu item under the finger. A hold may send no click, so the wait for one ends
// CLICK_MS after the lift or at the next press, and a key's click goes through (review 72786, A5).
function swallowRest(row: HTMLElement): void {
  const onMenu = (ev: Event) => {
    if (row.contains(ev.target as Node)) stop(ev);
  };
  window.addEventListener("contextmenu", onMenu, true);
  setTimeout(() => window.removeEventListener("contextmenu", onMenu, true), MENU_EVENT_MS);

  const click = new AbortController();
  const opts = { capture: true, signal: click.signal };
  let lifted = Infinity;
  window.addEventListener("pointerup", (ev) => (lifted = Math.min(lifted, ev.timeStamp)), opts);
  window.addEventListener(
    "click",
    (ev) => {
      if (ev.detail === 0) return;
      click.abort();
      if (ev.timeStamp - lifted <= CLICK_MS) stop(ev);
    },
    opts,
  );
  window.addEventListener("pointerdown", () => click.abort(), opts);
}

function stop(ev: Event): void {
  ev.preventDefault();
  ev.stopImmediatePropagation();
}

// The second tap of a double tap comes at most about 350 ms after the first, and may land a little off it.
const DOUBLE_TAP_MS = 400;
const DOUBLE_TAP_PX = 40;
// Where no side of the finger has room for the menu it lies under the finger, and a slower second tap
// would press an item: there a tap back on the opening point waits this long (review 72786, A3).
const COVERED_MS = 600;

type Point = { x: number; y: number };
const near = (e: MouseEvent, at: Point) => Math.hypot(e.clientX - at.x, e.clientY - at.y) <= DOUBLE_TAP_PX;

/** Keeps a second tap off a song menu that a tap or a hold opened at `at` (review 72782, 1 and 4).
 *  Armed as the menu appears, and while its song is still being looked up. A touch that went down
 *  before then, or within DOUBLE_TAP_MS of then or of the opening finger's lift, presses nothing in
 *  the menu; one back on `at` closes it, for COVERED_MS when the menu lies over `at`. `menu`, once it
 *  is on screen: rows that arrive late ("Queue for <friend>") move its items, so a touch down at that
 *  moment or within DOUBLE_TAP_MS after presses nothing (review 72786, A1). A tap that does press an
 *  item takes the rest of its own double tap with it. A mouse and the keyboard are never held back.
 *  Returns the disarm. */
export function guardSecondTap(at: Point, close: () => void, menu?: HTMLElement | null): () => void {
  const shown = performance.now();
  let until = shown + DOUBLE_TAP_MS;
  let movedUntil = 0;
  // A touch: did it come too soon after the menu opened (`late`: only for a menu over the finger), and
  // did the items move under it? Null for a mouse.
  type Press = { early: boolean; late: boolean; moved: boolean };
  const down = new Map<number, Press | null>();
  // The touch lifted last, while its click may still come. At first one that lifted just before the
  // menu appeared.
  let last: (Press & { lifted: number }) | null = { early: true, late: false, moved: false, lifted: shown };
  const onDown = (e: PointerEvent) => {
    last = null;
    const t = e.timeStamp;
    down.set(e.pointerId, e.pointerType === "mouse" ? null : { early: t < until, late: t < until - DOUBLE_TAP_MS + COVERED_MS, moved: t < movedUntil });
  };
  const onUp = (e: PointerEvent) => {
    let press = down.get(e.pointerId);
    down.delete(e.pointerId);
    if (press === undefined && e.pointerType !== "mouse") {
      // It went down before the menu appeared: the double tap's time runs from its lift.
      until = e.timeStamp + DOUBLE_TAP_MS;
      press = { early: true, late: false, moved: false };
    }
    last = press ? { ...press, lifted: e.timeStamp } : null;
  };
  const onClick = (e: PointerEvent) => {
    if (e.detail === 0) return;
    const press = last;
    last = null;
    if (!press || e.pointerType === "mouse" || e.timeStamp - press.lifted > CLICK_MS) return;
    const target = e.target as Element | null;
    const inMenu = !!target?.closest?.("[data-den-menu]");
    const back = near(e, at) && (press.early || (press.late && inMenu && covers(menu, at)));
    if (back || (inMenu && (press.early || press.moved))) {
      stop(e);
      if (back) close();
    } else if (target?.closest?.('[role="menuitem"]')) {
      swallowDoubleTap({ x: e.clientX, y: e.clientY });
    }
  };
  const armed = new AbortController();
  const opts = { capture: true, signal: armed.signal };
  window.addEventListener("pointerdown", onDown, opts);
  window.addEventListener("pointerup", onUp, opts);
  window.addEventListener("click", onClick, opts);
  // Told as the rows go in, before any event can land on them.
  if (menu && typeof MutationObserver !== "undefined") {
    const rows = new MutationObserver(() => {
      movedUntil = performance.now() + DOUBLE_TAP_MS;
      for (const press of down.values()) if (press) press.moved = true;
      if (last) last.moved = true;
    });
    rows.observe(menu, { childList: true });
    armed.signal.addEventListener("abort", () => rows.disconnect());
  }
  return () => armed.abort();
}

function covers(menu: HTMLElement | null | undefined, at: Point): boolean {
  const b = menu?.getBoundingClientRect();
  return !!b && at.x >= b.left && at.x <= b.right && at.y >= b.top && at.y <= b.bottom;
}

// A menu item was tapped at `at` and its menu closes. The second tap of a double tap then lands on the
// row beneath, where it opened that row's menu and, as a double-click, played it (review 72786, A4).
function swallowDoubleTap(at: Point): void {
  const until = performance.now() + DOUBLE_TAP_MS;
  let second = false;
  const rest = new AbortController();
  const opts = { capture: true, signal: rest.signal };
  window.addEventListener("pointerdown", (e) => (second = e.pointerType !== "mouse" && e.timeStamp < until && near(e, at)), opts);
  // Its mousedown too: Sort and Account open on that.
  for (const type of ["mousedown", "click", "dblclick"] as const) {
    window.addEventListener(
      type,
      (e) => {
        if (second && e.detail !== 0) stop(e);
      },
      opts,
    );
  }
  setTimeout(() => rest.abort(), DOUBLE_TAP_MS + CLICK_MS);
}
