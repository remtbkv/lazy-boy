// Lane 72724 (Rem's review, Dec 23, 2026): /reconnect's one row names when Lazy Boy stopped recording,
// as "Dec 23" and "7:12 PM" in the person's own zone, from the session's own last capture; with no
// time known the first sentence ends after "listening" (with no zone known, lane 72732 tells it in
// New York). Known answers for the pure line, then the page over a mocked session, app row, store
// offset and cookie.
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { reconnectLine } from "@/lib/reconnect-line";

const KEPT = "History up until then is still retained.";
// 00:12 UTC on Dec 24 is 7:12 PM on Dec 23 in New York (UTC-5).
const AT = Date.UTC(2026, 11, 24, 0, 12);

describe("reconnectLine", () => {
  it("names the day and time in the person's zone", () => {
    expect(reconnectLine(AT, -300)).toBe(`Lazy Boy stopped recording your listening on Dec 23 at 7:12 PM. ${KEPT}`);
    expect(reconnectLine(AT, 0)).toBe(`Lazy Boy stopped recording your listening on Dec 24 at 12:12 AM. ${KEPT}`);
    expect(reconnectLine(AT, 540)).toBe(`Lazy Boy stopped recording your listening on Dec 24 at 9:12 AM. ${KEPT}`);
  });
  it("ends after 'listening' with no time", () => {
    expect(reconnectLine(null, -300)).toBe(`Lazy Boy stopped recording your listening. ${KEPT}`);
    expect(reconnectLine(Number.NaN, 0)).toBe(`Lazy Boy stopped recording your listening. ${KEPT}`);
  });
  it("uses a plain space before AM/PM", () => {
    expect(reconnectLine(AT, -300)).not.toMatch(/\u202f/);
  });
});

const s = vi.hoisted(() => ({
  session: null as null | Record<string, unknown>,
  row: null as null | { lastOkAt: number | null; lastHarvestAt: number | null },
  cookie: undefined as string | undefined,
  storeOffset: null as number | null,
  rowReads: [] as string[],
  storeReads: [] as string[],
  fail: false,
}));
vi.mock("@/lib/auth", () => ({ auth: async () => s.session }));
vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (n: string) => (n === "tzoffset" && s.cookie !== undefined ? { value: s.cookie } : undefined) }) }));
vi.mock("@/lib/app-db", () => ({
  readIdentityRow: async (uid: string) => {
    s.rowReads.push(uid);
    if (s.fail) throw new Error("store down");
    return s.row;
  },
}));
vi.mock("@/lib/db", () => ({
  forUser: (uid: string) => ({
    // No IANA zone stored here; lane 72732's test covers the zone.
    getUserTz: async () => null,
    getUserTzOffset: async () => {
      s.storeReads.push(uid);
      return s.storeOffset;
    },
  }),
}));

const UID = "aaaaaaaaaaaa";
const deadGrant = { user: {}, expires: "", uid: UID, admin: false, error: "RefreshAccessTokenError" as const };
const page = async () => {
  const { default: Reconnect } = await import("@/app/(auth)/reconnect/page");
  return renderToStaticMarkup(await Reconnect()).replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");
};

beforeEach(() => {
  Object.assign(s, { session: null, row: null, cookie: undefined, storeOffset: null, rowReads: [], storeReads: [], fail: false });
});

describe("/reconnect's row", () => {
  it("a dead grant: its own last capture in the cookie's zone, and Connect Spotify", async () => {
    s.session = deadGrant;
    s.row = { lastOkAt: AT, lastHarvestAt: AT - 60_000 };
    s.cookie = "-300";
    const t = await page();
    expect(t).toContain(`Lazy Boy stopped recording your listening on Dec 23 at 7:12 PM. ${KEPT}`);
    expect(t).toContain("Connect Spotify");
    expect(s.rowReads).toEqual([UID]);
    expect(s.storeReads).toEqual([]);
  });
  it("no cookie: the store's offset; no offset anywhere: New York (lane 72732)", async () => {
    s.session = deadGrant;
    s.row = { lastOkAt: AT, lastHarvestAt: null };
    s.storeOffset = 540;
    expect(await page()).toContain("on Dec 24 at 9:12 AM.");
    s.storeOffset = null;
    expect(await page()).toContain(`Lazy Boy stopped recording your listening on Dec 23 at 7:12 PM. ${KEPT}`);
  });
  it("no capture known: no time", async () => {
    s.session = deadGrant;
    s.row = { lastOkAt: null, lastHarvestAt: null };
    s.cookie = "0";
    expect(await page()).toContain(`Lazy Boy stopped recording your listening. ${KEPT}`);
  });
  it("no session, or one the identity check refused: no read, no time", async () => {
    expect(await page()).toContain(`Lazy Boy stopped recording your listening. ${KEPT}`);
    s.session = { user: {}, expires: "" };
    expect(await page()).toContain(`Lazy Boy stopped recording your listening. ${KEPT}`);
    expect(s.rowReads).toEqual([]);
  });
  it("a failed read still renders the page, with no time", async () => {
    s.session = deadGrant;
    s.fail = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await page()).toContain(`Lazy Boy stopped recording your listening. ${KEPT}`);
  });
});
