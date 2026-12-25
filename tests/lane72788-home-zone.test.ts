// Lane 72788, review 72786: Home hands the day strip the person's zone and the server's instant (B1: passing
// the runtime's zone, or no instant, left every test green), and the All time card is as wide as its count
// on a phone (C1: five digits ran 2.9 px into the padding; measured in the lane's browser checks).
//
// The real DenHome to markup, as the server renders it, on a clock and in a process zone that differ from
// what it is handed: 12:00:01 AM on Dec 25 in New York, rendered at 11:59:59 PM, the process in Tokyo.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DenHome } from "@/app/(app)/home/den-home";
import { UserProvider } from "@/components/user-context";
import { copy } from "./copy-text";

const START_TZ = process.env.TZ;
beforeEach(() => {
  process.env.TZ = "Asia/Tokyo";
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-25T05:00:01Z"));
});
afterEach(() => {
  vi.useRealTimers();
  if (START_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = START_TZ;
});

function home(renderedAt: string) {
  const days = ["2026-12-24", "2026-12-23"];
  const html = renderToStaticMarkup(
    createElement(
      UserProvider,
      { uid: "ownerownerow" } as Parameters<typeof UserProvider>[0],
      createElement(DenHome, {
        daily: days.map((day) => ({ day, plays: 1, uniqueTracks: 1, durationMs: 200_000 })),
        allTime: { plays: 14_030, durationMs: 200_000, since: "2026-12-04T01:30:00.000Z" }, // 8:30 PM on Dec 3 in New York
        initialDay: days[0],
        initialTracks: [],
        tz: "America/New_York",
        renderedAt: Date.parse(renderedAt),
      } as Parameters<typeof DenHome>[0]),
    ),
  );
  return { html, labels: [...html.matchAll(/<div class="text-sm font-semibold">([^<]*)<\/div>/g)].map((m) => m[1]) };
}

it("the strip's labels are the person's day at the server's instant", () => {
  expect(home("2026-12-25T04:59:59Z").labels).toEqual([copy("SH49"), copy("SH50"), copy("HM45")]);
  expect(home("2026-12-25T05:00:01Z").labels).toEqual([copy("SH50"), "Dec 23", copy("HM45")]);
});

it("the since date is the person's, not the runtime's", () => {
  expect(home("2026-12-25T04:59:59Z").html).toContain(copy("HM46", { date: "12/3/26" }));
});

it("on a phone the All time card takes its count's width, and a day card keeps its own", () => {
  const cards = [...home("2026-12-25T04:59:59Z").html.matchAll(/<button[^>]*aria-pressed="[^"]*"[^>]*class="([^"]*min-w-\[104px\][^"]*)"/g)].map((m) => m[1].split(" "));
  expect(cards.map((c) => [c.includes("w-[104px]"), c.includes("w-auto")])).toEqual([[true, false], [true, false], [false, true]]);
});
