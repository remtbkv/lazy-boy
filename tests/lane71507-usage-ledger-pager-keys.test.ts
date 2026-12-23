// Lane 71507 (finding 71361-2, from lane 71361's seeded mutant sample of /usage). LedgerDays'
// window keydown handler (src/app/(app)/usage/ledger-days.tsx, the useEffect after `move`) pages
// the ledger: ArrowRight older, ArrowLeft newer, every other key left to the browser. No test ran
// it, so `e.key === "ArrowRight"` in its first guard passed the suite while ArrowRight stopped
// paging and Tab, Space and every other unmodified key paged newer and lost their default (Tab no
// longer moved focus). The repo has no DOM test environment, so this calls the component as a
// plain function with React's hooks stood in, as tests/lane70213-chrome-shell.test.ts does:
// useEffect runs at once, useMemo and useCallback compute in place, useState holds a chosen page
// index and records what its setter would make of it. A stub window catches the keydown listener;
// a stub document supplies the focused element. No store, fetch or Spotify.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LedgerRow } from "@/lib/db";

const h = vi.hoisted(() => ({
  start: 1,
  next: [] as number[],
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useEffect: (fn: () => void | (() => void)) => void fn(),
    useMemo: (fn: () => unknown) => fn(),
    useCallback: (fn: unknown) => fn,
    // The page index is LedgerDays' only useState: report the index each update would set.
    useState: (init: unknown) => [
      typeof init === "number" ? h.start : init,
      (v: unknown) => void h.next.push(typeof v === "function" ? v(h.start) : (v as number)),
    ],
  };
});

const { LedgerDays } = await import("@/app/(app)/usage/ledger-days");

// Three consecutive UTC days, newest first as readLedger returns them: pages 0, 1 and 2.
const ledger: LedgerRow[] = ["2026-12-05", "2026-12-04", "2026-12-03"].map((day) => ({
  day,
  reader: "day_plays",
  calls: 1,
  modeledRows: 10,
}));

let keydown: ((e: Partial<KeyboardEvent>) => void) | null = null;

function mount(active: Partial<HTMLElement> | null = null) {
  vi.stubGlobal("window", {
    addEventListener: (type: string, fn: never) => {
      if (type === "keydown") keydown = fn;
    },
    removeEventListener: () => {},
  });
  vi.stubGlobal("document", { activeElement: active });
  LedgerDays({ ledger });
  if (!keydown) throw new Error("LedgerDays added no keydown listener");
}

const press = (key: string, mods: Partial<KeyboardEvent> = {}) => {
  let prevented = false;
  keydown!({ key, preventDefault: () => void (prevented = true), ...mods });
  return prevented;
};

beforeEach(() => {
  h.start = 1;
  h.next = [];
  keydown = null;
});
afterEach(() => vi.unstubAllGlobals());

describe("71507: the /usage ledger pager's keys", () => {
  it("ArrowRight pages one day older and takes the key from the browser", () => {
    mount();
    expect(press("ArrowRight")).toBe(true);
    expect(h.next).toEqual([2]);
  });

  it("control: ArrowLeft pages one day newer and takes the key", () => {
    mount();
    expect(press("ArrowLeft")).toBe(true);
    expect(h.next).toEqual([0]);
  });

  it("Tab neither pages nor loses its default, so focus still moves", () => {
    mount();
    expect(press("Tab")).toBe(false);
    expect(h.next).toEqual([]);
  });

  it("Space, Enter, ArrowUp, ArrowDown and a letter neither page nor lose their default", () => {
    mount();
    for (const key of [" ", "Enter", "ArrowUp", "ArrowDown", "j"]) {
      expect(press(key), key).toBe(false);
    }
    expect(h.next).toEqual([]);
  });

  it("ArrowRight at the oldest page stays on it", () => {
    h.start = 2;
    mount();
    press("ArrowRight");
    expect(h.next).toEqual([2]);
  });

  it("Alt, Ctrl or Meta with an arrow leaves the key to the browser", () => {
    mount();
    for (const m of ["altKey", "ctrlKey", "metaKey"]) {
      expect(press("ArrowRight", { [m]: true }), m).toBe(false);
    }
    expect(h.next).toEqual([]);
  });

  it("a focused input, textarea, select or contenteditable keeps the arrows for itself", () => {
    for (const el of [
      { tagName: "INPUT", isContentEditable: false },
      { tagName: "TEXTAREA", isContentEditable: false },
      { tagName: "SELECT", isContentEditable: false },
      { tagName: "DIV", isContentEditable: true },
    ]) {
      mount(el);
      expect(press("ArrowRight"), el.tagName).toBe(false);
    }
    expect(h.next).toEqual([]);
  });
});
