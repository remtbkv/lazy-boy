// The hand that puts a view in its state once it has rendered: it opens the menu, types the search,
// presses the button. Controls are found by the label of the line on them, so a view still opens
// after Rem rewords the button. Its events are scripted ones (isTrusted false), which the frame lets
// through while it blocks a person's (frame.tsx).
import { scan, type Found } from "./scan";

export type Stage = ReturnType<typeof stage>;
type Target = string | Element;

export function stage(alive: () => boolean) {
  const wait = (ms: number) =>
    new Promise<void>((res, rej) => setTimeout(() => (alive() ? res() : rej(new Error("left"))), ms));
  /** Resolves with the first truthy answer; a view that never gets there says what it waited for. */
  const until = async <T>(what: string, f: () => T | null | undefined | false, ms = 8000): Promise<T> => {
    for (const end = Date.now() + ms; ; await wait(50)) {
      const v = f();
      if (v) return v;
      if (Date.now() > end) throw new Error(`${what} did not show up`);
    }
  };
  const shown = (f: Found) => f.rects.length > 0 && f.how !== "hidden";
  const find = (t: Target, nth = 0): Promise<Element> =>
    typeof t !== "string"
      ? Promise.resolve(t)
      : until(t, () => (/^[A-Z]+\d+$/.test(t) ? scan().filter((f) => f.label === t && shown(f)).map((f) => f.el)[nth] : document.querySelectorAll(t)[nth]));
  const center = (el: Element) => {
    const r = el.getBoundingClientRect();
    return { clientX: r.left + Math.min(r.width / 2, 120), clientY: r.top + r.height / 2 };
  };
  return {
    wait,
    until,
    find,
    async click(t: Target, nth = 0) {
      ((await find(t, nth)) as HTMLElement).click();
      await wait(60);
    },
    async hover(t: Target, nth = 0) {
      const el = await find(t, nth);
      for (const type of ["pointerover", "mouseover", "pointermove", "mousemove"]) {
        const make = type.startsWith("pointer") ? PointerEvent : MouseEvent;
        el.dispatchEvent(new make(type, { bubbles: true, cancelable: true, view: window, ...center(el) }));
      }
      await wait(60);
    },
    async menu(t: Target, nth = 0) {
      const el = await find(t, nth);
      el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, view: window, ...center(el) }));
      await wait(60);
    },
    async type(t: Target, text: string) {
      const el = (await find(t)) as HTMLInputElement;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, text);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      await wait(60);
    },
  };
}
