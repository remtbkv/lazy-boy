// Lane 71733 (lane 71715's onboarding design, L4, §1.6): Home's first-run band shows while the
// account has no recorded play and is gone once it has one; an empty day list says how plays arrive.
// DenHome rendered to static markup, its server actions stubbed (nothing here reads a store).
import { createElement, type FunctionComponent } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { TrackStats } from "@/lib/db";

vi.mock("@/app/(app)/history-actions", () => {
  const none = async () => null;
  return {
    allTimePlaysAction: none,
    dailyStatsAction: none,
    dayTracksAction: none,
    refreshHistoryAction: none,
    searchPlaysAction: async () => [],
  };
});

const BAND =
  "Welcome. Your last 50 plays are coming in now and your playlists take a minute or two. From here on, everything you play on Spotify is recorded.";
const EMPTY = "Nothing yet. Play something on Spotify and it shows up here in a couple of minutes.";
const DAY = "2026-12-19";

const track: TrackStats = {
  id: "t1",
  name: "Song One",
  artist: "Artist One",
  album: "Album One",
  plays: 1,
  lastPlayed: `${DAY}T15:00:00.000Z`,
} as TrackStats;

async function home(plays: number, tracks: TrackStats[], dayPlays = plays) {
  const { DenHome } = await import("@/app/(app)/home/den-home");
  const { UserProvider } = await import("@/components/user-context");
  const daily = dayPlays ? [{ day: DAY, plays: dayPlays, durationMs: 180_000 }] : [];
  // The child goes as createElement's third argument (react/no-children-prop); the cast drops
  // `children` from the props type so tsc does not ask for it in the second.
  const Provider = UserProvider as FunctionComponent<{ uid: string }>;
  const html = renderToStaticMarkup(
    createElement(
      Provider,
      { uid: "uuuuuuuuuuuu" },
      createElement(DenHome, {
        daily: daily as never,
        allTime: { plays, durationMs: plays * 180_000, since: plays ? `${DAY}T15:00:00.000Z` : null },
        initialDay: DAY,
        initialTracks: tracks,
        tz: 0, // converge's Home takes the zone offset (cookieTz)
      }),
    ),
  );
  return html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
}

describe("first Home (§1.6)", () => {
  it("a user with 0 plays sees the welcome band and the empty-list line", async () => {
    const h = await home(0, []);
    expect(h).toContain(BAND);
    expect(h).toContain(EMPTY);
    expect(h).not.toContain("No plays recorded here.");
  });

  it("a user with a play does not see the band", async () => {
    const h = await home(1, [track]);
    expect(h).not.toContain("Welcome.");
    expect(h).toContain("Song One");
  });

  it("the first sync's plays on the day strip end the band while the all-time count still reads 0", async () => {
    // The count holds only plays ruled not skipped (skipped = 0); the strip also holds a play still
    // waiting for its verdict (db.ts readDailyStats): the strip can move first.
    const h = await home(0, [track], 1);
    expect(h).not.toContain("Welcome.");
  });
});
