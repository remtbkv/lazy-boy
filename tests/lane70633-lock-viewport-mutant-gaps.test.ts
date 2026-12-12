// Lane 70633, hand-mutant pass over src/app/(app)/home/lock-viewport.tsx. The only test reading the
// file checks its comment (lane 8572); Home's page test (lane 70173) calls the page and reads its
// element tree without rendering it, so the client effect never runs. Each case below is green at main
// and red on a one-line mutant that passed every related test: L1 a class name den.css does not style,
// L3 the wrong element id (both leave Home scrolling as a page), L2 no cleanup (Playlists, a long grid
// that "MUST scroll", stays locked after Home).
//
// The repo has no DOM test environment, so useEffect runs its callback at once and keeps the cleanup,
// as in tests/lane8336-search-mode-zoom.test.ts. Stubbed: document, with a #den-root whose classList
// is a Set. The class the lock must set is read from den.css's `#den-root.<class>` rule that fixes the
// frame (height: 100dvh, overflow: hidden).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ cleanups: [] as (() => void)[] }));
vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useEffect: (fn: () => void | (() => void)) => {
      const c = fn();
      if (typeof c === "function") state.cleanups.push(c);
    },
  };
});

const { LockViewport } = await import("@/app/(app)/home/lock-viewport");

const classes = new Set<string>();
const root = {
  classList: {
    add: (c: string) => void classes.add(c),
    remove: (c: string) => void classes.delete(c),
    contains: (c: string) => classes.has(c),
    toggle: (c: string) => (classes.has(c) ? (classes.delete(c), false) : (classes.add(c), true)),
  },
};

function lockedClass(): string {
  const css = readFileSync(join(process.cwd(), "src/app/(app)/den.css"), "utf8");
  for (const m of css.matchAll(/#den-root\.([\w-]+)\s*\{([^}]*)\}/g)) {
    if (/height:\s*100dvh/.test(m[2]) && /overflow:\s*hidden/.test(m[2])) return m[1];
  }
  throw new Error("den.css has no #den-root.<class> rule with height: 100dvh and overflow: hidden");
}

beforeEach(() => {
  classes.clear();
  state.cleanups = [];
  vi.stubGlobal("document", { getElementById: (id: string) => (id === "den-root" ? root : null) });
});
afterEach(() => vi.unstubAllGlobals());

describe("LockViewport: Home's lock and its release (lane 70633)", () => {
  it("mounting puts den.css's locked-frame class on #den-root, and renders nothing", () => {
    const cls = lockedClass();
    expect(cls).toBe("den-locked");
    expect(LockViewport()).toBeNull();
    expect([...classes]).toEqual([cls]);
  });

  it("unmounting (leaving Home for Playlists) takes the class off again", () => {
    LockViewport();
    expect(state.cleanups).toHaveLength(1);
    state.cleanups[0]();
    expect([...classes]).toEqual([]);
  });
});
