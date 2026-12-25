// Lane 72712: the playlist page (/playlists/[id]) scrolled about 50 px past the window on desktop. From sm up the
// track list scrolls inside its own box, capped at calc(100vh - 25rem) (track-list.tsx), so the page around it must
// fit the window; its container's bottom padding, sm:pb-20, was the search pill's room on the pages that have one,
// and this page has none. Measured (tests/rehearsal/layout-geometry.mjs, a 150-song playlist): the document scrolled
// 47 px at 1280x800 and 1440x900 and 52 px at 1920x1080. With sm:pb-6 (the top's padding) it does not scroll.
// Phones keep pb-24: there the list flows and the page scrolls. The page is called as a function; its gate, store
// and list are stubbed. Fails on: sm:pb-20 back on either of the page's two containers.
import { describe, expect, it, vi } from "vitest";

const S = vi.hoisted(() => ({ cold: false }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/require-user", () => ({ requirePageUser: async () => ({ uid: "aaaaaaaaaaaa" }) }));
vi.mock("@/lib/db", () => ({
  forUser: (uid: string) => ({
    uid,
    getMeId: async () => "me",
    getPlaylistTracks: async () => (S.cold ? [] : [{ id: "t1", title: "One", artist: "A", uri: "spotify:track:t1", durationMs: 1000 }]),
    getPlaylistSnapshot: async () => (S.cold ? null : "snap"),
    getStoredPlaylist: async () => (S.cold ? null : { id: "p1", name: "P", ownerId: "me", image: null, trackCount: 1 }),
    getPlaylistHeader: async () => null,
    storePlaylistHeader: async () => {},
  }),
}));
vi.mock("@/lib/session", async () => {
  const { SpotifyError } = await import("@/lib/spotify");
  return {
    getSpotify: async () => ({
      playlist: async () => {
        throw new SpotifyError(429, "refused");
      },
    }),
  };
});
vi.mock("@/components/playlist-tracks-sync", () => ({ PlaylistTracksSync: () => null }));
vi.mock("@/components/track-list", () => ({ TrackList: () => null }));

const { default: PlaylistDetailPage } = await import("@/app/(app)/playlists/[id]/page");

type El = { type: unknown; props: Record<string, unknown> };
const PAGE = "mx-auto w-full max-w-5xl flex-1 px-4 pb-24 pt-7 sm:px-6 sm:pb-6 sm:pt-6";

describe("72712: the playlist page adds no bottom room on desktop", () => {
  it.each([false, true])("cold %s: the <main> pads its bottom as its top from sm up", async (cold) => {
    S.cold = cold;
    const el = (await PlaylistDetailPage({ params: Promise.resolve({ id: "p1" }) })) as El;
    expect(el.type).toBe("main");
    expect(el.props.className).toBe(PAGE);
  });
});
