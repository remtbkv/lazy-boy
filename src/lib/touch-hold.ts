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

// What the browser still sends for the hold that opened the menu: Android's contextmenu on the row,
// and the click when the finger lifts, which would toggle the row, close the menu (armMenuClosers)
// or press the menu item under the finger. A hold may send no click, so the next press ends the wait
// for one and its own click goes through.
function swallowRest(row: HTMLElement): void {
  const stop = (ev: Event) => {
    ev.preventDefault();
    ev.stopImmediatePropagation();
  };
  const onMenu = (ev: Event) => {
    if (row.contains(ev.target as Node)) stop(ev);
  };
  window.addEventListener("contextmenu", onMenu, true);
  setTimeout(() => window.removeEventListener("contextmenu", onMenu, true), MENU_EVENT_MS);

  const click = new AbortController();
  const opts = { capture: true, signal: click.signal };
  window.addEventListener(
    "click",
    (ev) => {
      click.abort();
      stop(ev);
    },
    opts,
  );
  window.addEventListener("pointerdown", () => click.abort(), opts);
}
