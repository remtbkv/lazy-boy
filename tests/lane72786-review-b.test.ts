// Lane 72786's review of fix/72783-day-labels at e2c465e6. Red on that head: a finding.
// Lane 72788: the no-cookie cases read the zone from the page itself, not from a copy of its line, and the
// app's words go by label.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const jar = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (k: string) => (jar.has(k) ? { value: jar.get(k) } : undefined) }) }));
vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("@/lib/require-user", () => ({ requirePageUser: async () => ({ uid: "aaaaaaaaaaaa", admin: true }) }));
vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { name: "Rem" } }) }));
vi.mock("@/lib/capture-read", () => ({ readCapture: async () => null }));
const PAYLOAD = vi.hoisted(() => ({ tzOffsetMinutes: -300, dayZone: "America/New_York", daily: [], allTime: { plays: 0, durationMs: 0, since: null }, initialDay: "2026-12-24", initialTracks: [] })); // built in December
vi.mock("@/lib/db", async (orig) => ({
  ...(await orig<typeof import("@/lib/db")>()),
  forUser: () => ({ getCurrentHomePayload: async () => PAYLOAD, getHistoryManifest: async () => null }),
}));
import HomePage from "@/app/(app)/home/page";
import { DenHome } from "@/app/(app)/home/den-home";
import { DayCards } from "@/app/(app)/home/day-cards";
import { clockTime, dayLabel, shortDate } from "@/lib/format";
import { addDays, dayOf, todayIn } from "@/lib/play-day";
import { cookieDayZone } from "@/lib/tz";
import { copy } from "./copy-text";

const START = process.env.TZ;
beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(() => {
  vi.useRealTimers();
  jar.clear();
  if (START === undefined) delete process.env.TZ;
  else process.env.TZ = START;
});

// The reference: Intl in the zone, never the code under review.
const fmts = new Map<string, Intl.DateTimeFormat>();
const fmt = (zone: string, o: Intl.DateTimeFormatOptions) => {
  const k = zone + JSON.stringify(o);
  if (!fmts.has(k)) fmts.set(k, new Intl.DateTimeFormat("en-US", { timeZone: zone, ...o }));
  return fmts.get(k)!;
};
const ref = (ms: number, zone: string) => {
  const p = Object.fromEntries(fmt(zone, { year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(ms).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
};
const ZONES = ["America/New_York", "Asia/Kolkata", "Asia/Kathmandu", "Pacific/Tongatapu", "Pacific/Apia", "Pacific/Auckland", "Australia/Lord_Howe", "America/St_Johns", "Pacific/Marquesas", "America/Santiago", "Pacific/Kiritimati"];
const DAYS = ["2026-11-01", "2027-03-14", "2026-12-25", "2027-04-04", "2026-09-06"];

describe.each(["UTC", "America/New_York", "Asia/Kolkata"])("the process in %s", (proc) => {
  beforeEach(() => void (process.env.TZ = proc));
  it("today, yesterday, short dates and times, every 20 min around each day, in each zone", () => {
    const wrong: string[] = [];
    for (const zone of ZONES) for (const day of DAYS)
      for (let t = Date.parse(`${day}T00:00:00Z`) - 26 * 3600_000, i = 0; i < 150; i++, t += 20 * 60_000 + (i % 3 ? 0 : 1000)) {
        const want = ref(t, zone), today = todayIn(zone, t);
        if (today !== want) wrong.push(`${zone} ${new Date(t).toISOString()} today ${today} want ${want}`);
        if (dayLabel(want, today) !== copy("SH49") || dayLabel(addDays(want, -1), today) !== copy("SH50") || /day/.test(dayLabel(addDays(want, -2), today)) || /day/.test(dayLabel(addDays(want, 1), today))) wrong.push(`${zone} label ${want}`);
        const [y, m, d] = want.split("-").map(Number);
        if (shortDate(new Date(t).toISOString(), zone) !== `${m}/${d}/${y % 100}`) wrong.push(`${zone} short ${want}`);
        const clock = fmt(zone, { hour: "numeric", minute: "2-digit" }).format(t).replace(/\s/g, " ");
        if (clockTime(t, zone) !== clock) wrong.push(`${zone} clock ${clockTime(t, zone)} want ${clock}`);
      }
    expect(wrong.slice(0, 5)).toEqual([]);
  }, 60_000);
});

it("a forged cookie gives a zone Intl knows, a number in range, or none, and never throws downstream", async () => {
  const evil = ["<script>", "'); DROP TABLE plays;--", "+05:30", "-99:99", "\0", "__proto__", "a".repeat(5000), "GMT+25", "", " ", "Etc/Unknown"];
  for (const v of evil) for (const o of ["1e400", "NaN", "-0", "0x1F4", "99999999", "", "'; DROP", "330.7"]) {
    jar.set("tzname", v).set("tzoffset", o);
    const z = (await cookieDayZone()) ?? 0;
    expect(() => [todayIn(z), clockTime(Date.now(), z), shortDate("2026-07-02T04:30:00Z", z)]).not.toThrow();
    expect(typeof z === "number" ? z >= -720 && z <= 840 : z).toEqual(typeof z === "number" ? true : expect.stringMatching(/^[A-Za-z_/+\-0-9:]{1,64}$/));
  }
});

describe("no cookie, a first visit: page.tsx reads payload.tzOffsetMinutes, though the payload names the zone (dayZone)", () => {
  const payload = PAYLOAD;
  type El = { type?: unknown; props?: { children?: unknown; tz?: string | number } };
  const find = (n: unknown): El | undefined =>
    Array.isArray(n) ? n.map(find).find(Boolean) : n && typeof n === "object" ? ((n as El).type === DenHome ? (n as El) : find((n as El).props?.children)) : undefined;
  let pageZone: string | number;
  beforeEach(async () => void (pageZone = find(await HomePage())!.props!.tz!));
  it("the since date of a summer play at 12:30 AM", () => {
    expect(shortDate("2026-07-02T04:30:00Z", pageZone)).toBe(shortDate("2026-07-02T04:30:00Z", payload.dayZone));
  });
  it("today, after the clocks change and before a sync rebuilds the payload", () => {
    const now = Date.parse("2027-03-15T04:30:00Z"); // 12:30 AM on Mar 15 in New York
    expect(todayIn(pageZone, now)).toBe(dayOf(now / 1000, payload.dayZone));
  });
});

it("control: the strip renders in +13 and +5:30", () => {
  vi.setSystemTime(new Date("2026-12-24T11:30:00Z"));
  const html = (tz: string | number, day: string) => renderToStaticMarkup(createElement(DayCards, { daily: [{ day, plays: 1, uniqueTracks: 1, durationMs: 1 }], selected: day, allTime: { plays: 1, durationMs: 1, since: null }, tz, onSelect: () => {}, onExtend: async () => true } as unknown as Parameters<typeof DayCards>[0]));
  expect(html(780, "2026-12-25")).toContain(copy("SH49"));
  expect(html("Asia/Kolkata", "2026-12-24")).toContain(copy("SH49"));
});
