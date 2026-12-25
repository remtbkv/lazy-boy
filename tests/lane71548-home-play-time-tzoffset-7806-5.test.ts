// Lane 71548, findings 7806-5 and 71292-3 (decided by lane 71590, DECIDED.md Q53: tzoffset shift).
// Home's play times and the rate-limit retry time render twice: on the server (UTC on Vercel) and
// in the browser (the user's zone). The server formatted them in its own zone, so every Home load
// outside UTC with rows put a different time in the server's HTML than the browser's first render,
// and the phone fold's suppressHydrationWarning sits on the <p>, not the <span> holding the time.
// The fix shifts the server's render by the browser's `tzoffset` cookie, so its text is the
// browser's. Since lane 72783 the browser reads the same `tz`, not its own zone: the two renders
// always match, and a stale cookie's text goes when TimezoneCookie republishes and refreshes.
//
// No test DOM: the server view is the real component rendered to markup with TZ=UTC and no
// window; the browser view is today's client formatting with TZ=America/New_York.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { UserProvider } from "@/components/user-context";
import { DenHome } from "@/app/(app)/home/den-home";
import { RateLimitNotice } from "@/app/(app)/home/rate-limit-notice";
import type { TrackStats } from "@/lib/db";
import { copy, html as escaped } from "./copy-text";

vi.hoisted(() => {
  process.env.TZ = "UTC";
});

const NY = -300; // the tzoffset cookie a New York browser publishes in December
const PLAYED = "2026-12-18T18:05:00.000Z"; // 1:05 PM in New York
const UNTIL = Date.UTC(2099, 0, 1, 13, 5); // 8:05 AM in New York
const OPTS = { hour: "numeric", minute: "2-digit" } as const;

/** Today's client render: the browser formats in its own zone. */
function browserText(at: string | number): string {
  process.env.TZ = "America/New_York";
  try {
    return new Date(at).toLocaleTimeString(undefined, OPTS);
  } finally {
    process.env.TZ = "UTC";
  }
}

const html = (el: Parameters<typeof renderToStaticMarkup>[0]) =>
  renderToStaticMarkup(el).replace(/<!-- -->/g, "").replace(/&nbsp;/g, " ");

const track: TrackStats = {
  id: "t1",
  name: "Song One",
  artist: "Artist One",
  uri: "spotify:track:t1",
  album: "Album One",
  albumImage: null,
  durationMs: 200_000,
  plays: 1,
  lastPlayed: PLAYED,
  firstPlayed: PLAYED,
  source: null,
};

function serverHome(tz: number): string {
  return html(
    createElement(
      UserProvider,
      { uid: "ownerownerow" } as Parameters<typeof UserProvider>[0],
      createElement(DenHome, {
        daily: [{ day: "2026-12-18", plays: 1, uniqueTracks: 1, durationMs: 200_000 }],
        allTime: { plays: 1, durationMs: 200_000, since: PLAYED },
        initialDay: "2026-12-18",
        initialTracks: [track],
        tz,
      } as Parameters<typeof DenHome>[0]),
    ),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  process.env.TZ = "UTC";
});

describe("Home's play time (7806-5)", () => {
  it("control: the browser reads the play at 1:05 PM", () => {
    expect(browserText(PLAYED)).toMatch(/^(1:05\s?PM|13:05)$/);
  });

  it("the server renders the browser's time in the phone fold and the desktop cell", () => {
    expect(typeof window).toBe("undefined");
    const out = serverHome(NY);
    const want = browserText(PLAYED);
    const cells = out.split(want).length - 1;
    expect(out).toContain("Song One");
    expect(cells).toBe(2); // phone fold span + desktop cell
    expect(out).not.toContain(new Date(PLAYED).toLocaleTimeString(undefined, OPTS)); // UTC's 6:05 PM
  });
});

describe("RateLimitNotice retry time (7806-5)", () => {
  it("the server renders the retry time on the browser's clock", () => {
    const out = html(createElement(RateLimitNotice, { until: UNTIL, tz: NY } as Parameters<typeof RateLimitNotice>[0]));
    expect(out).toContain(escaped(copy("HM37", { time: browserText(UNTIL) })));
  });

  it("the browser reads the zone the server was given, not its own (lane 72783)", () => {
    vi.stubGlobal("window", {});
    process.env.TZ = "Asia/Tokyo";
    const out = html(createElement(RateLimitNotice, { until: UNTIL, tz: NY } as Parameters<typeof RateLimitNotice>[0]));
    expect(out).toContain(escaped(copy("HM37", { time: browserText(UNTIL) })));
  });
});
