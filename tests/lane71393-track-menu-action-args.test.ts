// Lane 71470, finding 71393-2 (lane 71393's seeded mutant sample of identity-track-menu.tsx, its mutant #5).
// Pins the argument order of `trackMenuAction(name, artist)` in src/components/identity-track-menu.tsx (the
// call in IdentityTrackMenu's effect) against `trackMenuAction(name: string, artist: string)` in
// src/app/(app)/actions.ts. Every other mock of trackMenuAction ignores its arguments, so the swapped call
// `trackMenuAction(artist, name)` passed the full suite; swapped, every search and day-row right-click would
// look the song up by the wrong fields and toast "This song isn't in the library yet."
//
// Harness copied from lane70233: the component is called as a function with React's hooks stubbed (the repo
// has no DOM test environment). Real: identity-track-menu.tsx and track-context-menu.tsx's closers. Stubbed:
// the server action (it records its arguments and answers ok), the toast, TrackContextMenu's render, and
// `window` (a plain EventTarget, requestAnimationFrame as a 0 ms timer).
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  effects: [] as (() => void | (() => void))[],
  sets: [] as unknown[],
  calls: [] as unknown[][],
  errors: [] as string[],
}));
const RES = vi.hoisted(() => ({
  track: { id: "t1", title: "Song", artist: "Artist", uri: "spotify:track:t1" },
  playlists: [{ id: "p1", name: "Mix" }],
}));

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
vi.mock("@/components/user-context", () => ({ useUid: () => "u71470" }));
vi.mock("@/app/(app)/actions", () => ({
  trackMenuAction: async (...args: unknown[]) => {
    state.calls.push(args);
    return { ok: true, ...RES };
  },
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

vi.stubGlobal("window", new EventTarget());
vi.stubGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb, 0));
vi.stubGlobal("cancelAnimationFrame", (h: ReturnType<typeof setTimeout>) => clearTimeout(h));

const { IdentityTrackMenu } = await import("@/components/identity-track-menu");

beforeEach(() => {
  state.effects = [];
  state.sets = [];
  state.calls = [];
  state.errors = [];
});

describe("identity-track-menu.tsx: trackMenuAction's arguments", () => {
  it("resolves the row by (name, artist), in that order", async () => {
    IdentityTrackMenu({ name: "Song", artist: "Artist", x: 1, y: 1, onClose: () => {} });
    for (const e of state.effects) e();
    await new Promise((r) => setTimeout(r, 10));
    expect(state.calls).toEqual([["u71470", "Song", "Artist"]]);
    expect(state.sets).toEqual([RES]);
    expect(state.errors).toEqual([]);
  });
});
