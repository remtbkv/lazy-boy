// Lane 70239 review of 0d152af (finding 70208-7): the resolved identity menu's Play from list is
// pinned, but not that it offers Play now and stays play-only. A mutant dropping `withPlay`
// (identity-track-menu.tsx, mutant F1) passes every related test, and the search and day rows then
// lose "Play now". Green at main, red on F1. Harness: lane 70233's.
import { describe, expect, it, vi } from "vitest";

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  const RES = {
    track: { id: "t1", title: "Song", artist: "Artist", uri: "spotify:track:t1" },
    playlists: [{ id: "p1", name: "Mix" }],
  };
  return {
    ...real,
    useEffect: () => {},
    useLayoutEffect: () => {},
    useRef: (v: unknown) => ({ current: v }),
    useState: () => [RES, () => {}],
  };
});
vi.mock("@/lib/toast", () => ({ toast: { success: () => {}, error: () => {} } }));
vi.mock("@/components/user-context", () => ({ useUid: () => "u70239" }));
vi.mock("@/app/(app)/actions", () => ({
  trackMenuAction: async () => ({ ok: false, error: "unused" }),
  addToQueueAction: async () => ({ ok: true }),
  playFromPlaylistAction: async () => ({ ok: true }),
  playTrackAction: async () => ({ ok: true }),
  removeFromPlaylistAction: async () => ({ ok: true }),
  saveToLikedAction: async () => ({ ok: true }),
}));
vi.mock("@/components/track-context-menu", async (orig) => {
  const real = await orig<typeof import("@/components/track-context-menu")>();
  return { ...real, TrackContextMenu: () => null };
});

const { IdentityTrackMenu } = await import("@/components/identity-track-menu");

describe("identity-track-menu.tsx: the resolved menu offers Play now, play-only (review 70239, F1)", () => {
  it("a search row and a day row both get withPlay and playOnly", () => {
    for (const playedFrom of [undefined, "Mix"]) {
      const el = IdentityTrackMenu({ name: "Song", artist: "Artist", playedFrom, x: 1, y: 1, onClose: () => {} });
      const props = (el as unknown as { props: Record<string, unknown> }).props;
      expect([props.withPlay, props.playOnly]).toEqual([true, true]);
    }
  });
});
