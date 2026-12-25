// Lane 72783: Home's day cards read "Yesterday" for today between 7 PM and midnight Eastern, and the
// all-time card a "since" date one day late: both were computed on the rendering runtime's clock (UTC
// on the server), and suppressHydrationWarning kept the server's text. The labels now come from the
// person's zone (`tz`) on both sides, so the server's markup and the browser's first render agree.
//
// Every case runs with the process in UTC (the server) and in America/New_York (a browser): the two
// must give the same, right text. Run the file under TZ=UTC and TZ=America/New_York as well.
import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `browser`: useSyncExternalStore answers its browser snapshot, as React does after hydration.
const H = vi.hoisted(() => ({ browser: false }));
vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  return {
    ...real,
    useSyncExternalStore: (sub: (cb: () => void) => () => void, get: () => unknown, server?: () => unknown) =>
      H.browser ? get() : real.useSyncExternalStore(sub, get, server),
  };
});

const jar = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (k: string) => (jar.has(k) ? { value: jar.get(k) } : undefined) }),
}));

import { DayCards } from "@/app/(app)/home/day-cards";
import { RateLimitNotice } from "@/app/(app)/home/rate-limit-notice";
import { clockTime } from "@/lib/format";
import { cookieDayZone } from "@/lib/tz";
import { copy } from "./copy-text";

const START_TZ = process.env.TZ;
const setTz = (tz: string | undefined) => {
  if (tz === undefined) delete process.env.TZ;
  else process.env.TZ = tz;
};
const text = (el: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(el).replace(/<!-- -->/g, "");

type Cards = { days: string[]; tz: string | number; since?: string | null; renderedAt?: number };
const cards = ({ days, tz, since = null, renderedAt }: Cards) =>
  text(
    createElement(DayCards, {
      daily: days.map((day) => ({ day, plays: 1, uniqueTracks: 1, durationMs: 60_000 })),
      selected: days[0],
      allTime: { plays: 1, durationMs: 60_000, since },
      tz,
      renderedAt,
      onSelect: () => {},
      onExtend: async () => true,
    } as Parameters<typeof DayCards>[0]),
  );
/** Each card's first line, All time's last. */
const labels = (html: string) => [...html.matchAll(/<div class="text-sm font-semibold">([^<]*)<\/div>/g)].map((m) => m[1]);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  H.browser = false;
  jar.clear();
  setTz(START_TZ);
});

// [case, now, tz, the strip's days, their labels]
const CASES: [string, string, string | number, string[], string[]][] = [
  ["8:59 PM Eastern", "2026-12-25T01:59:00Z", -300, ["2026-12-24", "2026-12-23", "2026-12-22"], [copy("SH49"), copy("SH50"), "Dec 22"]],
  ["8:59 PM Eastern, by zone name", "2026-12-25T01:59:00Z", "America/New_York", ["2026-12-24", "2026-12-23", "2026-12-22"], [copy("SH49"), copy("SH50"), "Dec 22"]],
  ["12:01 AM Eastern", "2026-12-25T05:01:00Z", -300, ["2026-12-25", "2026-12-24", "2026-12-23"], [copy("SH49"), copy("SH50"), "Dec 23"]],
  ["Tokyo, a day ahead of UTC", "2026-12-24T16:00:00Z", 540, ["2026-12-25", "2026-12-24", "2026-12-23"], [copy("SH49"), copy("SH50"), "Dec 23"]],
  ["New York's 23-hour day, 1:30 AM before the change", "2027-03-14T06:30:00Z", "America/New_York", ["2027-03-14", "2027-03-13", "2027-03-12"], [copy("SH49"), copy("SH50"), "Mar 12"]],
  ["New York's 23-hour day, 11:59 PM after the change", "2027-03-15T03:59:00Z", "America/New_York", ["2027-03-14", "2027-03-13", "2027-03-12"], [copy("SH49"), copy("SH50"), "Mar 12"]],
  ["the same minute by offset", "2027-03-15T03:59:00Z", -240, ["2027-03-14", "2027-03-13", "2027-03-12"], [copy("SH49"), copy("SH50"), "Mar 12"]],
  ["12:30 AM after the 23-hour day", "2027-03-15T04:30:00Z", "America/New_York", ["2027-03-15", "2027-03-14", "2027-03-13"], [copy("SH49"), copy("SH50"), "Mar 13"]],
];

describe.each(["UTC", "America/New_York"])("Home's day labels, the process in %s", (zone) => {
  beforeEach(() => setTz(zone));

  it.each(CASES)("%s", (_name, now, tz, days, want) => {
    vi.setSystemTime(new Date(now));
    expect(labels(cards({ days, tz }))).toEqual([...want, copy("HM45")]);
  });

  it("the since date is the person's calendar date", () => {
    vi.setSystemTime(new Date("2026-12-25T01:59:00Z"));
    const since = (at: string, tz: string | number) => cards({ days: ["2026-12-24"], tz, since: at }).match(new RegExp(copy("HM46", { date: "([\\d/]+)" })))?.[1];
    expect(since("2026-12-04T01:30:00.000Z", -300)).toBe("12/3/26");
    expect(since("2026-12-03T16:00:00.000Z", 540)).toBe("12/4/26");
    // 12:30 AM on Jul 2 in New York's summer: December's offset alone would say 7/1.
    expect(since("2026-07-02T04:30:00.000Z", "America/New_York")).toBe("7/2/26");
  });

  it("play times and the retry time are on the person's clock, server and browser alike", () => {
    const both = (f: () => string) => {
      const server = f();
      vi.stubGlobal("window", {});
      const browser = f();
      vi.unstubAllGlobals();
      return [server, browser];
    };
    expect(both(() => clockTime("2026-12-25T01:59:00Z", -300))).toEqual(["8:59 PM", "8:59 PM"]);
    expect(both(() => clockTime("2026-12-25T01:59:00Z", 540))).toEqual(["10:59 AM", "10:59 AM"]);
    // 9:05 PM in New York's summer, whatever today's offset is.
    expect(both(() => clockTime("2026-07-02T01:05:00Z", "America/New_York"))).toEqual(["9:05 PM", "9:05 PM"]);
    const notice = () => text(createElement(RateLimitNotice, { until: Date.parse("2026-12-25T02:10:00Z"), tz: 540 }));
    for (const out of both(notice)) expect(out).toContain(copy("HM37", { time: "11:10 AM" }));
  });

  it("midnight between the server's render and the browser's: hydration reads the server's day, then the browser's", () => {
    vi.setSystemTime(new Date("2026-12-25T05:00:01Z"));
    const strip: Cards = { days: ["2026-12-24", "2026-12-23"], tz: -300, renderedAt: Date.parse("2026-12-25T04:59:59Z") };
    expect(labels(cards(strip))).toEqual([copy("SH49"), copy("SH50"), copy("HM45")]);
    H.browser = true;
    vi.stubGlobal("window", { matchMedia: () => ({ matches: false }) });
    expect(labels(cards(strip))).toEqual([copy("SH50"), "Dec 23", copy("HM45")]);
  });
});

it("the page's zone is the cookies': the zone name, else the offset, else none", async () => {
  expect(await cookieDayZone()).toBeNull();
  jar.set("tzoffset", "-300");
  expect(await cookieDayZone()).toBe(-300);
  jar.set("tzname", "Not/AZone");
  expect(await cookieDayZone()).toBe(-300);
  jar.set("tzname", "America/New_York");
  expect(await cookieDayZone()).toBe("America/New_York");
});

it("nothing in the day cards or the retry line silences a hydration mismatch", () => {
  for (const f of ["day-cards.tsx", "rate-limit-notice.tsx"]) {
    expect(readFileSync(path.resolve(__dirname, "../src/app/(app)/home", f), "utf8")).not.toContain("suppressHydrationWarning");
  }
});
