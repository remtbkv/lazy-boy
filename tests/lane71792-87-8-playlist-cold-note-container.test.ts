// Lane 71792, finding 71787-8 (the container half): a playlist page with nothing cached whose live
// header read fails with anything but a 404 (a 429, a 403, a 5xx) returned its "Couldn't load this
// playlist right now" note without the <main> page container every other return of the page uses.
// The (app) layout has no <main>, so the note ran edge to edge under the header. The page is
// called as a function; its gate, store and Spotify client are stubbed.
import { describe, expect, it, vi } from "vitest";
import { FORBIDDEN_PLAYLIST } from "@/lib/spotify/messages";
import { copy } from "./copy-text";

const S = vi.hoisted(() => ({ status: 429 }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/require-user", () => ({ requirePageUser: async () => ({ uid: "aaaaaaaaaaaa" }) }));
vi.mock("@/lib/db", () => ({
  forUser: (uid: string) => ({
    uid,
    getMeId: async () => "me",
    getPlaylistTracks: async () => [],
    getPlaylistSnapshot: async () => null,
    getStoredPlaylist: async () => null,
    getPlaylistHeader: async () => null,
    storePlaylistHeader: async () => {},
  }),
}));
vi.mock("@/lib/session", async () => {
  const { SpotifyError } = await import("@/lib/spotify");
  return {
    getSpotify: async () => ({
      playlist: async () => {
        throw new SpotifyError(S.status, "refused");
      },
    }),
  };
});
vi.mock("@/components/playlist-tracks-sync", () => ({ PlaylistTracksSync: () => null }));
vi.mock("@/components/track-list", () => ({ TrackList: () => null }));

const { default: PlaylistDetailPage } = await import("@/app/(app)/playlists/[id]/page");

type El = { type: unknown; props: Record<string, unknown> };
const text = (n: unknown): string => {
  if (n == null || typeof n === "boolean") return "";
  if (typeof n === "string" || typeof n === "number") return String(n);
  if (Array.isArray(n)) return n.map(text).join("");
  if (typeof n === "object" && "props" in n) return text((n as El).props.children);
  return "";
};

describe("71787-8: the cold path's note sits in the page container", () => {
  it.each([429, 403, 502])("a %i on the live header read: <main> with the standard container classes", async (status) => {
    S.status = status;
    const el = (await PlaylistDetailPage({ params: Promise.resolve({ id: "gone" }) })) as El;
    expect(el.type).toBe("main");
    expect(el.props.className).toBe("mx-auto w-full max-w-5xl flex-1 px-4 pb-24 pt-7 sm:px-6 sm:pb-6 sm:pt-6");
    // Land 71758: converge names the cause, and a 403 is another account's playlist (FORBIDDEN_PLAYLIST).
    expect(text(el)).toContain(status === 403 ? FORBIDDEN_PLAYLIST : copy("PD4"));
  });
});
