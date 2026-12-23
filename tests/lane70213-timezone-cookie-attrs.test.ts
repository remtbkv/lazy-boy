// Lane 70213 (hand mutants over the client shell). Lane 70252 holds the tzoffset cookie's sign and
// its no-change skip at the writer (src/components/timezone-cookie.tsx); nothing holds the cookie's
// attributes. Without `path=/` the cookie set on /home is not sent with /playlists or /usage, whose
// server renders then bucket by the stored offset instead; a short max-age drops it between visits,
// and every visit after that pays a second server render (router.refresh). Same harness as 70252:
// useEffect runs at once, a stub document, getTimezoneOffset pinned. No store, fetch or Spotify.
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return { ...real, useEffect: (fn: () => void) => void fn() };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));

const { TimezoneCookie } = await import("@/components/timezone-cookie");
/** A browser cookie jar in small: reads give `initial`, each write is recorded (lane 71710). */
function jar(initial: string) {
  const writes: string[] = [];
  return {
    writes,
    // TimezoneCookie republishes on the tab's return (lane 71792, 71787-9).
    visibilityState: "visible",
    addEventListener: () => {},
    removeEventListener: () => {},
    get cookie() {
      return initial;
    },
    set cookie(v: string) {
      writes.push(v);
    },
  };
}

describe("70213: the tzoffset cookie's attributes", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("Berlin in summer (UTC+2) publishes +120 for the whole site for a year", () => {
    const doc = jar("");
    vi.stubGlobal("document", doc);
    vi.spyOn(Date.prototype, "getTimezoneOffset").mockReturnValue(-120);
    TimezoneCookie();
    // production writes tzoffset first, then tzname (the zone /api/sync stores)
    const parts = doc.writes[0].split("; ");
    expect(parts[0]).toBe("tzoffset=120");
    expect(parts).toContain("path=/");
    expect(parts).toContain("max-age=31536000");
    expect(parts).toContain("samesite=lax");
  });
});
