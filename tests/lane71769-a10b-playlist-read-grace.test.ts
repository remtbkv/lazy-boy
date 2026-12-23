// Lane 71769, finding 71740 A10 (second bullet): the cron's rescan stopped only BETWEEN
// playlists at its deadline (20 s into the tick), and a playlist's own read had no deadline, so a
// 10,000-track playlist (100 pages, 35-55 s) begun near the deadline ran into the tick's
// maxDuration of 60 s and was killed with nothing committed. A read begun before the deadline now
// stops between its pages 30 s past it, by 50 s into the tick, and the scan ends as cut: nothing
// written for that playlist, the scan not stamped, no throw. A read that ends inside those 30 s is
// stored as before. The real Spotify client against a scripted fetch whose every page costs
// 500 ms of the (fake) clock, the owner's store.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { syncLibrary } from "@/lib/sync/library";
import { ownerStore, ownerUid } from "./owner-store";
import { resetStore } from "./adversarial/helpers";

const PAGE_MS = 500;
// Five songs a page, not Spotify's hundred: what the stop reads is the page count, and a light page keeps the file
// inside its timeout on a loaded machine (lane 71769's final run timed out at 15 s with 100 a page).
const PER_PAGE = 5;

function scripted(pagesOf: number) {
  const pages: number[] = [];
  const total = pagesOf * PER_PAGE;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname === "/v1/me/playlists") {
      return Response.json({
        items: [
          {
            id: "big",
            name: "big",
            owner: { id: "rem-spotify" },
            items: { total },
            images: [],
            public: false,
            collaborative: false,
            snapshot_id: "snap-big",
          },
        ],
        next: null,
        total: 1,
      });
    }
    if (url.pathname === "/v1/me/tracks") return Response.json({ items: [], next: null, total: 0 });
    if (url.pathname !== "/v1/playlists/big/items") throw new Error(`unexpected ${url.pathname}`);
    vi.setSystemTime(Date.now() + PAGE_MS);
    const offset = Number(url.searchParams.get("offset") ?? 0);
    pages.push(offset);
    const end = Math.min(offset + PER_PAGE, total);
    const items = [];
    for (let i = offset; i < end; i++) {
      items.push({
        added_at: "2026-10-01T12:00:00Z",
        item: { id: `t${i}`, name: `song ${i}`, uri: `spotify:track:t${i}`, type: "track", artists: [{ name: "a" }], album: { name: "al", images: [] }, duration_ms: 200_000 },
      });
    }
    const next = end < total ? `https://api.spotify.com/v1/playlists/big/items?limit=${PER_PAGE}&offset=${end}` : null;
    return Response.json({ items, next, total });
  });
  return pages;
}

beforeEach(async () => {
  await resetStore();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-12-19T06:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("one long playlist read inside the cron's rescan (71740 A10)", () => {
  it("a 100-page read begun before the deadline stops 30 s past it: nothing written, not stamped, no throw", async () => {
    const pages = scripted(100);
    const { spotifyClient } = await import("@/lib/spotify");
    const sp = spotifyClient(ownerUid(), { uid: ownerUid(), accessToken: "tok" }, true, "test");
    const deadline = Date.now() + 1_000;
    await syncLibrary(sp, ownerStore(), undefined, { meId: "rem-spotify", deadline });
    // Past the deadline (the read had begun), and short of the list's 100 pages.
    expect(pages.length).toBeGreaterThan(2);
    expect(pages.length).toBeLessThan(100);
    expect(Date.now()).toBeLessThanOrEqual(deadline + 30_000 + PAGE_MS);
    expect((await ownerStore().getPlaylistSnapshots()).has("big")).toBe(false);
    expect(await ownerStore().getPlaylistTracks("big")).toEqual([]);
    expect(await ownerStore().getLibrarySyncedAt()).toBeNull();
  }, 60_000);

  it("a 40-page read (20 s) begun before the deadline finishes inside the 30 s and is stored", async () => {
    const pages = scripted(40);
    const { spotifyClient } = await import("@/lib/spotify");
    const sp = spotifyClient(ownerUid(), { uid: ownerUid(), accessToken: "tok" }, true, "test");
    await syncLibrary(sp, ownerStore(), undefined, { meId: "rem-spotify", deadline: Date.now() + 1_000 });
    expect(pages.length).toBe(40);
    expect((await ownerStore().getPlaylistSnapshots()).get("big")).toBe("snap-big");
    expect((await ownerStore().getPlaylistTracks("big")).length).toBe(40 * PER_PAGE);
  }, 60_000);

  it("with no deadline (the client's scan, Clean's cold start) the 100-page read runs to the end", async () => {
    const pages = scripted(100);
    const { spotifyClient } = await import("@/lib/spotify");
    const sp = spotifyClient(ownerUid(), { uid: ownerUid(), accessToken: "tok" }, true, "test");
    await syncLibrary(sp, ownerStore(), undefined, { meId: "rem-spotify" });
    expect(pages.length).toBe(100);
    expect((await ownerStore().getPlaylistTracks("big")).length).toBe(100 * PER_PAGE);
  }, 60_000);
});
