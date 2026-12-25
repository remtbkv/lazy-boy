// Lane 70233, finding 70208-7 (lane 70208's hand-mutant audit of the track menus; its identity-track-menu
// cases ported here). lane8576 covers IdentityTrackMenu's pending window only. Nothing pinned what the
// resolved menu offers or what its two failure paths do, so each of these survived every related test:
// "Play from" on a day row whose play came from no playlist offering every playlist (`!playedFrom` for
// `playedFrom === undefined`), offering every playlist but the one the play came from (`!==`), the answer's
// playlists dropped, a refusal leaving the menu set (no onClose), and a transport failure closing without
// the "Couldn't load the menu" toast.
//
// The component is called as a function with React's hooks stubbed (the repo has no DOM test environment),
// as in lane8576. Real: identity-track-menu.tsx and track-context-menu.tsx's closers. Stubbed: the server
// action (its answer set per test), the toast, TrackContextMenu's render, and `window` (a plain EventTarget,
// requestAnimationFrame as a 0 ms timer).
import { beforeEach, describe, expect, it, vi } from "vitest";
import { copy } from "./copy-text";

const state = vi.hoisted(() => ({
  seed: undefined as unknown,
  effects: [] as (() => void | (() => void))[],
  sets: [] as unknown[],
  answer: undefined as unknown,
  errors: [] as string[],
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
    useState: (v: unknown) => [state.seed === undefined ? v : state.seed, (n: unknown) => void state.sets.push(n)],
  };
});
vi.mock("@/lib/toast", () => ({
  toast: { success: () => {}, error: (m: string) => state.errors.push(m) },
}));
vi.mock("@/components/user-context", () => ({ useUid: () => "u70233" }));
vi.mock("@/app/(app)/actions", () => ({
  trackMenuAction: async () => {
    if (state.answer instanceof Error) throw state.answer;
    return state.answer;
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

const RES = {
  track: { id: "t1", title: "Song", artist: "Artist", uri: "spotify:track:t1" },
  playlists: [
    { id: "p1", name: "Mix" },
    { id: "p2", name: "Gym" },
  ],
};

beforeEach(() => {
  state.seed = undefined;
  state.effects = [];
  state.sets = [];
  state.answer = undefined;
  state.errors = [];
});

// The menu as rendered once the answer has landed (useState seeded with it): the names "Play from" offers.
function offered(playedFrom?: string | null): string[] {
  state.seed = RES;
  const el = IdentityTrackMenu({ name: "Song", artist: "Artist", playedFrom, x: 1, y: 1, onClose: () => {} });
  const props = (el as unknown as { props: { playFrom: { name: string }[] } }).props;
  return props.playFrom.map((p) => p.name);
}

// Open the menu with `answer` as trackMenuAction's result (an Error is thrown), run its effect and let the
// answer land.
async function open(answer: unknown) {
  state.answer = answer;
  let closed = 0;
  const el = IdentityTrackMenu({ name: "Song", artist: "Artist", x: 1, y: 1, onClose: () => void closed++ });
  for (const e of state.effects) e();
  await new Promise((r) => setTimeout(r, 10));
  return { el, closed: () => closed };
}

describe("identity-track-menu.tsx: what the resolved menu offers", () => {
  it("control: a search row (playedFrom undefined) offers every playlist holding the song", () => {
    expect(offered(undefined)).toEqual(["Mix", "Gym"]);
  });

  it("a day row whose play came from no playlist (playedFrom null) offers none", () => {
    expect(offered(null)).toEqual([]);
  });

  it("a day row whose play came from an empty-named context offers none", () => {
    expect(offered("")).toEqual([]);
  });

  it("a day row offers only the playlist the play came from", () => {
    expect(offered("Gym")).toEqual(["Gym"]);
  });

  it("a day row whose From playlist does not hold the song offers none", () => {
    expect(offered("Road trip")).toEqual([]);
  });
});

describe("identity-track-menu.tsx: the answer and its failure paths", () => {
  it("control: nothing renders before the answer lands", async () => {
    const r = await open({ ok: true, ...RES });
    expect(r.el).toBeNull();
    expect(state.errors).toEqual([]);
    expect(r.closed()).toBe(0);
  });

  it("the answer's track and playlists reach the menu", async () => {
    await open({ ok: true, ...RES });
    expect(state.sets).toEqual([RES]);
  });

  it("a song not in the library says so and closes", async () => {
    const r = await open({ ok: false, error: "Not in your library" });
    expect(state.errors).toEqual(["Not in your library"]);
    expect(r.closed()).toBe(1);
    expect(state.sets).toEqual([]);
  });

  it("a transport failure says the menu could not load and closes", async () => {
    const r = await open(new TypeError("Failed to fetch"));
    expect(state.errors).toEqual([copy("SH42")]);
    expect(r.closed()).toBe(1);
    expect(state.sets).toEqual([]);
  });
});
