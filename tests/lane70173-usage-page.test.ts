// Lane 70173 (hand-mutant pass over the page loaders). What /usage shows from the rows it is
// handed, which no test held at 10067ca beyond the errors list's server label (lane 8181): the
// ledger's window (a fortnight, the page's own comment), the open lists per story, the reader's
// clock on each time (tz is minutes to ADD to UTC, src/lib/tz.ts), the quota table's banned rows,
// the capture card, and a store failure on the capture read. Each case names the mutant it kills.
//
// The real UsagePage rendered to markup; the telemetry loader, the tz read and the user's store
// are mocked with fixed rows, so no store, Turso or Spotify is reached (no TURSO_PLATFORM_TOKEN:
// liveCounters answers null).
// Landed by lane 70328 (finding 70173-4) with one control case added: the admin page renders
// with its store-costs section, which holds on every mutant above.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UsageTelemetry } from "@/app/(app)/usage/telemetry";
import type { CaptureHealth } from "@/lib/capture-health";
import { copy, ESCAPED, unescape } from "./copy-text";

const state = vi.hoisted(() => ({
  tz: 0,
  admin: true,
  days: [] as number[],
  capture: (async () => null) as () => Promise<unknown>,
  telemetry: null as unknown,
}));
vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
  redirect: () => {
    throw new Error("REDIRECT /login");
  },
}));
vi.mock("@/lib/require-user", () => ({ requirePageUser: async () => ({ uid: "aaaaaaaaaaaa", admin: state.admin }) }));
vi.mock("@/lib/tz", () => ({ tzOffsetMinutes: async () => state.tz }));
vi.mock("@/lib/db", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db")>();
  return { ...real, forUser: () => ({}) };
});
// Lane 71710 (converge): production's /usage reads capture from the app database (capture-read.ts readCapture).
vi.mock("@/lib/capture-read", () => ({
  readCapture: async () => ({ health: await state.capture(), rpCooldownUntil: 0 }),
}));
vi.mock("@/app/(app)/usage/telemetry", () => ({
  loadUsageTelemetry: async (days: number) => {
    state.days.push(days);
    return state.telemetry;
  },
}));

const HOME_OPEN = "2026-12-01T10:00:00.000Z";
const PLAYLISTS_OPEN = "2026-12-02T15:00:00.000Z";
const DAY = 86_400_000;
const W1 = Date.parse("2026-12-03T15:50:00.000Z");

function telemetry(): UsageTelemetry {
  return {
    ledger: [],
    budget: [],
    spotifyCalls: [],
    client: {
      pages: [
        { page: "/home", views: 1, avgVisitMs: null, errors: 0, stats: { fcp: { n: 1, p50: 1000, p95: 2500 } } },
        { page: "/playlists", views: 1, avgVisitMs: null, errors: 0, stats: {} },
      ],
      opens: [
        { page: "/home", at: HOME_OPEN, kind: "load", from: null, errors: 0, parts: {} },
        { page: "/playlists", at: PLAYLISTS_OPEN, kind: "load", from: null, errors: 0, parts: {} },
      ],
      errors: [],
    },
    quotaWindows: [
      { windowStart: W1, calls: 20, rateLimited: 1, bySource: [{ source: "cron", calls: 20 }], banTs: W1 + 3_600_000, banRetryAfterS: 0, callsBeforeBan: 19 },
      { windowStart: W1 - DAY, calls: 5, rateLimited: 0, bySource: [{ source: "cron", calls: 5 }], banTs: null, banRetryAfterS: null, callsBeforeBan: null },
    ],
    down: { ledger: false, client: false, spotifyCalls: false, quotaWindows: false, budget: false },
  } as UsageTelemetry;
}

async function html(): Promise<string> {
  state.telemetry = telemetry();
  const UsagePage = (await import("@/app/(app)/usage/page")).default;
  return renderToStaticMarkup(await UsagePage()).replace(/<!-- -->/g, "");
}
const plain = (s: string) => s.replace(/<[^>]+>/g, " ").replace(ESCAPED, unescape).replace(/\s+/g, " ");

describe("70173: /usage renders its rows as the reader should read them", () => {
  afterEach(() => {
    state.tz = 0;
    state.admin = true;
    state.capture = async () => null;
  });

  it("control: the admin's page renders with its store-costs section", async () => {
    const out = plain(await html());
    expect(out).toContain("what each read path costs the store");
  });

  it("a signed-in user who is not the admin gets a 404 before any telemetry read (U1)", async () => {
    state.admin = false;
    const before = state.days.length;
    await expect(html()).rejects.toThrow("NOT_FOUND");
    console.log(`[70173 usage non-admin] telemetry reads=${state.days.length - before}`);
    expect(state.days.length).toBe(before);
  });

  it("the ledger is a 14-day window, read and labeled so (U2)", async () => {
    const out = plain(await html());
    console.log(`[70173 usage days] loadUsageTelemetry(${state.days.at(-1)})`);
    expect(state.days.at(-1)).toBe(14);
    expect(out).toContain("last 14 days");
  });

  it("each story lists its own page's opens only, a one-second p50 reads 1.0s (U3, U4)", async () => {
    const page = await html();
    const [home, playlists] = page.split(/<h3[^>]*>Playlists /);
    console.log(`[70173 usage stories] home has Dec 1=${home.includes("Dec 1, 10:00 AM")} Dec 2=${home.includes("Dec 2, 3:00 PM")}`);
    expect(home).toContain("Dec 1, 10:00 AM");
    expect(home).not.toContain("Dec 2, 3:00 PM");
    expect(playlists).toContain("Dec 2, 3:00 PM");
    expect(plain(home)).toContain("first paint 1.0s / 2.5s");
  });

  it("times are on the reader's clock: tz +120 shows a 10:00 UTC open at 12:00 PM (U8)", async () => {
    state.tz = 120;
    const page = await html();
    expect(page).toContain("Dec 1, 12:00 PM");
    expect(page).not.toContain("Dec 1, 8:00 AM");
  });

  it("the quota day that hit the wall is the red row, and a 0 s Retry-After adds no ban length (U6, U7)", async () => {
    const page = await html();
    const rows = [...page.matchAll(/<tr class="([^"]*)"><td class="py-1 font-mono text-xs">([^<]*)<\/td><td[^>]*>(\d+)<\/td>[\s\S]*?<\/tr>/g)];
    const byCalls = Object.fromEntries(rows.map((m) => [m[3], { cls: m[1], row: plain(m[0]) }]));
    console.log(`[70173 usage quota] ${JSON.stringify(byCalls)}`);
    expect(byCalls["20"].cls).toBe("text-destructive");
    expect(byCalls["5"].cls).toBe("");
    expect(byCalls["20"].row).toContain("at 19 calls");
    expect(byCalls["20"].row).not.toContain("m ban");
  });

  it("the capture card shows when capture stopped, and not when it is fine (U9)", async () => {
    const stopped: CaptureHealth = { ok: false, staleForMs: 5 * 3_600_000, reason: "stale" };
    state.capture = async () => stopped;
    expect(plain(await html())).toContain(`history capture ${copy("HM43", { age: copy("HM34", { n: 5 }) })}`);
    state.capture = async () => ({ ok: true, staleForMs: 0, reason: null });
    expect(await html()).not.toContain("history capture");
  });

  it("a failed capture read leaves the rest of the page up (U10)", async () => {
    state.capture = async () => {
      throw new Error("store down");
    };
    const out = plain(await html());
    expect(out).toContain("what each read path costs the store");
    expect(out).not.toContain("history capture");
  });
});
