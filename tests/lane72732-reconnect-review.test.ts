// Lane 72732 (review of fix/72724-pages): /reconnect sends a healthy session to /home before anything
// renders or clears; the stop time is the later of the last successful step and the last harvest; it
// is told in the person's IANA zone when their store has one (DST-correct), else the tzoffset cookie,
// else the store's offset, else New York; an empty cookie is no cookie.
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { reconnectLine } from "@/lib/reconnect-line";

const KEPT = "History up until then is still retained.";
// 23:30 UTC on Jul 4 is 7:30 PM in New York (EDT, UTC-4) and 4:30 PM in Los Angeles (PDT, UTC-7).
const JUL = Date.UTC(2026, 6, 4, 23, 30);
// 00:12 UTC on Dec 24 is 7:12 PM on Dec 23 in New York (EST, UTC-5).
const DEC = Date.UTC(2026, 11, 24, 0, 12);

describe("reconnectLine in an IANA zone", () => {
  it("follows the zone's daylight time", () => {
    expect(reconnectLine(JUL, "America/New_York")).toBe(`Lazy Boy stopped recording your listening on Jul 4 at 7:30 PM. ${KEPT}`);
    expect(reconnectLine(JUL, "America/Los_Angeles")).toBe(`Lazy Boy stopped recording your listening on Jul 4 at 4:30 PM. ${KEPT}`);
    expect(reconnectLine(DEC, "America/New_York")).toBe(`Lazy Boy stopped recording your listening on Dec 23 at 7:12 PM. ${KEPT}`);
  });
  it("still takes an offset in minutes", () => {
    expect(reconnectLine(DEC, -300)).toBe(`Lazy Boy stopped recording your listening on Dec 23 at 7:12 PM. ${KEPT}`);
  });
});

const s = vi.hoisted(() => ({
  session: null as null | Record<string, unknown>,
  row: null as null | { lastOkAt: number | null; lastHarvestAt: number | null },
  cookie: undefined as string | undefined,
  zone: null as string | null,
  storeOffset: null as number | null,
  reads: [] as string[],
}));
vi.mock("@/lib/auth", () => ({ auth: async () => s.session }));
vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (n: string) => (n === "tzoffset" && s.cookie !== undefined ? { value: s.cookie } : undefined) }) }));
vi.mock("@/lib/app-db", () => ({
  readIdentityRow: async (uid: string) => {
    s.reads.push(`row:${uid}`);
    return s.row;
  },
}));
vi.mock("@/lib/db", () => ({
  forUser: (uid: string) => ({
    getUserTz: async () => {
      s.reads.push(`zone:${uid}`);
      return s.zone;
    },
    getUserTzOffset: async () => {
      s.reads.push(`offset:${uid}`);
      return s.storeOffset;
    },
  }),
}));

const UID = "aaaaaaaaaaaa";
const deadGrant = { user: {}, expires: "", uid: UID, admin: false, error: "RefreshAccessTokenError" as const };
const healthy = { user: {}, expires: "", uid: UID, admin: false };
const render = async () => {
  const { default: Reconnect } = await import("@/app/(auth)/reconnect/page");
  return renderToStaticMarkup(await Reconnect());
};
const page = async () => (await render()).replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");

beforeEach(() => {
  Object.assign(s, { session: null, row: null, cookie: undefined, zone: null, storeOffset: null, reads: [] });
});

describe("/reconnect, review of fix/72724-pages", () => {
  it("a healthy session goes to /home before anything renders, clears or is read", async () => {
    s.session = healthy;
    s.row = { lastOkAt: DEC, lastHarvestAt: null };
    await expect(render()).rejects.toThrow("redirect /home");
    expect(s.reads).toEqual([]);
  });

  it("the stop time is the later of the last successful step and the last harvest", async () => {
    s.session = deadGrant;
    s.cookie = "-300";
    // A step that harvested and then hit a quota, a rate limit, a timeout or backoff: lastOkAt is older.
    s.row = { lastOkAt: DEC - 3 * 3_600_000, lastHarvestAt: DEC };
    expect(await page()).toContain(`on Dec 23 at 7:12 PM. ${KEPT}`);
    s.row = { lastOkAt: DEC, lastHarvestAt: DEC - 3 * 3_600_000 };
    expect(await page()).toContain(`on Dec 23 at 7:12 PM. ${KEPT}`);
  });

  it("the store's IANA zone comes first, DST-correct, over the cookie's offset", async () => {
    s.session = deadGrant;
    s.row = { lastOkAt: JUL, lastHarvestAt: null };
    s.zone = "America/Los_Angeles";
    s.cookie = "-480"; // a winter offset left in the cookie would read 3:30 PM
    expect(await page()).toContain("on Jul 4 at 4:30 PM.");
  });

  it("no zone: the cookie's offset", async () => {
    s.session = deadGrant;
    s.row = { lastOkAt: DEC, lastHarvestAt: null };
    s.cookie = "540";
    expect(await page()).toContain("on Dec 24 at 9:12 AM.");
  });

  it("an empty cookie is not UTC: with nothing else known, New York", async () => {
    s.session = deadGrant;
    s.row = { lastOkAt: JUL, lastHarvestAt: null };
    s.cookie = "";
    expect(await page()).toContain("on Jul 4 at 7:30 PM.");
    s.cookie = undefined;
    expect(await page()).toContain("on Jul 4 at 7:30 PM.");
  });
});

describe("cookieTzOffsetMinutes (tz.ts)", () => {
  it("an empty or blank cookie is no cookie, not offset 0", async () => {
    const { cookieTzOffsetMinutes } = await import("@/lib/tz");
    s.cookie = "";
    expect(await cookieTzOffsetMinutes()).toBeNull();
    s.cookie = " ";
    expect(await cookieTzOffsetMinutes()).toBeNull();
    s.cookie = "0";
    expect(await cookieTzOffsetMinutes()).toBe(0);
    s.cookie = "-300";
    expect(await cookieTzOffsetMinutes()).toBe(-300);
  });
});
