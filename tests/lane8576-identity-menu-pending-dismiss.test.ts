// Lane 8576, finding 7919-2 (lane 7919's components audit; its red test ported and extended here).
// IdentityTrackMenu (search rows and day rows) renders nothing until trackMenuAction answers
// (`if (!res) return null;`), and the dismiss listeners (click, contextmenu, scroll, resize,
// Escape) belonged to TrackContextMenu alone, which only mounts once the answer lands. A left click
// elsewhere, a scroll or Escape while the action was in flight cancelled nothing: when the answer
// landed the menu opened at the old pointer position over whatever the user had moved on to. The
// pending window now arms the same closers (armMenuClosers, shared with TrackContextMenu).
//
// The component is called as a function with React's hooks stubbed (the repo has no DOM test
// environment). Real: identity-track-menu.tsx's effect and track-context-menu.tsx's closers.
// Stubbed: the server action (a promise the test settles), the toast, TrackContextMenu's render,
// and `window` (a plain EventTarget, requestAnimationFrame as a 0 ms timer).
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  effects: [] as (() => void | (() => void))[],
  sets: [] as unknown[],
  resolve: null as null | ((v: unknown) => void),
  errors: [] as string[],
}));
// The pending action's resolver as openThen reads it: a direct read of state.resolve keeps
// TypeScript's narrowing from openThen's own `state.resolve = null`, which the effect replaces.
const pendingResolve = () => state.resolve;

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useEffect: (fn: () => void | (() => void)) => {
      state.effects.push(fn);
    },
    useLayoutEffect: () => {},
    useRef: (v: unknown) => ({ current: v }),
    useState: (v: unknown) => [v, (n: unknown) => void state.sets.push(n)],
  };
});
vi.mock("@/lib/toast", () => ({
  toast: { success: () => {}, error: (m: string) => state.errors.push(m) },
}));
vi.mock("@/components/user-context", () => ({ useUid: () => "u8576" }));
vi.mock("@/app/(app)/actions", () => ({
  trackMenuAction: () =>
    new Promise((r) => {
      state.resolve = r;
    }),
  addToQueueAction: async () => ({ ok: true }),
  playFromPlaylistAction: async () => ({ ok: true }),
  playTrackAction: async () => ({ ok: true }),
  removeFromPlaylistAction: async () => ({ ok: true }),
  saveToLikedAction: async () => ({ ok: true }),
  playerSetPlayingAction: async () => ({ ok: true }),
}));
// The real module (its closers), with only the open menu's render stubbed out.
vi.mock("@/components/track-context-menu", async (orig) => {
  const real = await orig<typeof import("@/components/track-context-menu")>();
  return { ...real, TrackContextMenu: () => null };
});

const win = new EventTarget();
vi.stubGlobal("window", win);
vi.stubGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb, 0));
vi.stubGlobal("cancelAnimationFrame", (h: ReturnType<typeof setTimeout>) => clearTimeout(h));

const { IdentityTrackMenu } = await import("@/components/identity-track-menu");

const answer = {
  ok: true,
  track: { id: "t1", title: "Song", artist: "Artist", uri: "spotify:track:t1" },
  playlists: [{ id: "p1", name: "Mix" }],
};
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

// Right-click a row, let the opening right-click's frame pass, `before` (the dismissal) while the
// action is in flight, then the answer lands, then `after`.
async function openThen(before: () => void, after: () => void = () => {}) {
  state.effects = [];
  state.sets = [];
  state.resolve = null;
  let closed = 0;
  const onClose = () => void closed++;
  const out = IdentityTrackMenu({ name: "Song", artist: "Artist", x: 10, y: 10, onClose });
  expect(out).toBeNull(); // pending: nothing on screen yet
  for (const e of state.effects) e();
  await tick();
  before();
  pendingResolve()?.(answer);
  await tick();
  after();
  return { closed, opened: state.sets.some((s) => s !== null) };
}

describe("7919-2: dismissing a pending identity menu", () => {
  it("a left click elsewhere before the answer lands closes it and it never opens", async () => {
    const r = await openThen(() => win.dispatchEvent(new Event("click")));
    expect(r.opened).toBe(false);
    expect(r.closed).toBe(1);
  });

  it("a scroll before the answer lands closes it and it never opens", async () => {
    const r = await openThen(() => win.dispatchEvent(new Event("scroll")));
    expect(r.opened).toBe(false);
    expect(r.closed).toBe(1);
  });

  it("Escape before the answer lands closes it and it never opens", async () => {
    const esc = Object.assign(new Event("keydown"), { key: "Escape" });
    const r = await openThen(() => win.dispatchEvent(esc));
    expect(r.opened).toBe(false);
    expect(r.closed).toBe(1);
  });

  it("control: with no dismissal the answer opens the menu", async () => {
    const r = await openThen(() => {});
    expect(r.opened).toBe(true);
    expect(r.closed).toBe(0);
  });

  it("control: once the answer lands the pending closers are gone (the open menu arms its own)", async () => {
    const r = await openThen(
      () => {},
      () => win.dispatchEvent(new Event("click")),
    );
    expect(r.opened).toBe(true);
    expect(r.closed).toBe(0);
  });
});
