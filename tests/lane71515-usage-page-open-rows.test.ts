// Lane 71515 (findings 71361-1, -4, -5, -6 from lane 71361's seeded mutant sample over /usage).
// Four things /usage shows that no test held: a nav open's origin and its nav time (page.tsx
// `nav{open.from ? ` from ${open.from}` : ""}`), the open row's error count only when there is
// one (`open.errors > 0`), the quota table's day cell (`.split(",").slice(0, 1).join("")`), and
// the spotify calls section's own down flag (`down.spotifyCalls ? <Unavailable />`).
// The real UsagePage rendered to markup with the mocks of tests/lane70173-usage-page.test.ts and
// tests/lane70870-usage-budget-down-wire.test.ts: the telemetry loader, the tz read and the
// user's store are mocked, so no store, Turso or Spotify is reached.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { UsageTelemetry } from "@/app/(app)/usage/telemetry";

const state = vi.hoisted(() => ({ telemetry: null as unknown }));
vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
  redirect: () => {
    throw new Error("REDIRECT /login");
  },
}));
vi.mock("@/lib/require-user", () => ({ requirePageUser: async () => ({ uid: "aaaaaaaaaaaa", admin: true }) }));
vi.mock("@/lib/tz", () => ({ tzOffsetMinutes: async () => 0 }));
vi.mock("@/lib/db", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db")>();
  return { ...real, forUser: () => ({ getCaptureHealth: async () => null }) };
});
vi.mock("@/app/(app)/usage/telemetry", () => ({ loadUsageTelemetry: async () => state.telemetry }));

const UP = { ledger: false, client: false, spotifyCalls: false, quotaWindows: false, budget: false };
const DAY = 86_400_000;
const W1 = Date.parse("2026-12-03T15:50:00.000Z");

function telemetry(down: Partial<UsageTelemetry["down"]> = {}): UsageTelemetry {
  return {
    ledger: [],
    budget: [],
    spotifyCalls: [],
    client: {
      pages: [{ page: "/home", views: 3, avgVisitMs: null, errors: 2, stats: {} }],
      opens: [
        { page: "/home", at: "2026-12-01T10:00:00.000Z", kind: "load", from: null, errors: 0, parts: {} },
        { page: "/home", at: "2026-12-01T11:00:00.000Z", kind: "nav", from: "/playlists", errors: 2, parts: { "nav-ms": 300 } },
        { page: "/home", at: "2026-12-01T12:00:00.000Z", kind: "nav", from: null, errors: 0, parts: {} },
      ],
      errors: [],
    },
    quotaWindows: [
      { windowStart: W1, calls: 20, rateLimited: 1, bySource: [{ source: "cron", calls: 20 }], banTs: W1 + 3_600_000, banRetryAfterS: 0, callsBeforeBan: 19 },
      { windowStart: W1 - DAY, calls: 5, rateLimited: 0, bySource: [{ source: "cron", calls: 5 }], banTs: null, banRetryAfterS: null, callsBeforeBan: null },
    ],
    down: { ...UP, ...down },
  } as UsageTelemetry;
}

async function html(down: Partial<UsageTelemetry["down"]> = {}): Promise<string> {
  state.telemetry = telemetry(down);
  const UsagePage = (await import("@/app/(app)/usage/page")).default;
  return renderToStaticMarkup(await UsagePage()).replace(/<!-- -->/g, "");
}
const plain = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

/** Each open row's first cell as text, keyed by its time. */
async function openRows(): Promise<Record<string, string>> {
  const page = await html();
  const cells = [...page.matchAll(/<td class="whitespace-nowrap py-1 text-muted-foreground">([\s\S]*?)<\/td>/g)].map((m) => plain(m[1]));
  console.log(`[71515 open rows] ${JSON.stringify(cells)}`);
  return Object.fromEntries(cells.map((c) => [c.slice(0, c.indexOf(" ", c.indexOf(",") + 2)), c]));
}

describe("71515: /usage's open rows, quota day cell and spotify calls flag", () => {
  it("a nav open from /playlists reads its origin and nav time; one with no origin reads plain nav (71361-1)", async () => {
    const rows = await openRows();
    expect(rows["Dec 1, 11:00"]).toContain("nav from /playlists 300ms");
    expect(rows["Dec 1, 12:00"]).toBe("Dec 1, 12:00 PM nav");
    expect(rows["Dec 1, 10:00"]).toBe("Dec 1, 10:00 AM load");
  });

  it("an open row with no errors says nothing of errors; one with two reads '· 2 error' (71361-6)", async () => {
    const rows = await openRows();
    expect(rows["Dec 1, 10:00"]).not.toContain("error");
    expect(rows["Dec 1, 12:00"]).not.toContain("error");
    expect(rows["Dec 1, 11:00"]).toContain("· 2 error");
  });

  it("the quota table's day cell reads the window's day (71361-4)", async () => {
    const page = await html();
    const rows = [...page.matchAll(/<tr class="([^"]*)"><td class="py-1 font-mono text-xs">([^<]*)<\/td><td[^>]*>(\d+)<\/td>/g)];
    const dayByCalls = Object.fromEntries(rows.map((m) => [m[3], m[2]]));
    console.log(`[71515 quota day] ${JSON.stringify(dayByCalls)}`);
    expect(dayByCalls["20"]).toBe("Dec 3");
    expect(dayByCalls["5"]).toBe("Dec 2");
  });

  it("the spotify calls section reads its own down flag (71361-5)", async () => {
    const section = async (down: Partial<UsageTelemetry["down"]>) => {
      const page = await html(down);
      const from = page.indexOf(">spotify calls</h2>");
      expect(from).toBeGreaterThan(-1);
      return plain(page.slice(from, page.indexOf("</section>", from)));
    };
    const up = await section({});
    const down = await section({ spotifyCalls: true });
    console.log(`[71515 spotify calls] up=${JSON.stringify(up)} down=${JSON.stringify(down)}`);
    expect(up).toContain("No Spotify calls recorded.");
    expect(up).not.toContain("Unavailable");
    expect(down).toContain("Unavailable — the log store did not answer.");
    expect(down).not.toContain("No Spotify calls recorded.");
  });
});
