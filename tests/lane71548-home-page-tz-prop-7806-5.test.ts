// Lane 71548, findings 7806-5 and 71292-3 (decided by lane 71590, DECIDED.md Q53: tzoffset shift):
// Home's page hands DenHome and RateLimitNotice the browser's offset for the times they render on
// the server: the `tzoffset` cookie, else the zone the Home payload was built with (its offset until lane 72788), and no store
// read is added for it (Q53: "no new request"). Harness: lane 70173's (tests/lane70173-home-page.test.ts);
// the page is not rendered, the test reads the props it hands its children.
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  cookie: null as string | number | null,
  payloadTz: 0,
  dayZone: 0 as string | number,
  reads: [] as string[],
}));
vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({
  redirect: () => {
    throw new Error("REDIRECT /login");
  },
}));
vi.mock("@/lib/require-user", () => ({ requirePageUser: async () => ({ uid: "aaaaaaaaaaaa", admin: true }) }));
vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { name: "Rem Turatbekov" } }) }));
vi.mock("@/lib/tz", () => ({
  tzOffsetMinutes: async () => {
    state.reads.push("tzOffsetMinutes");
    return 0;
  },
  cookieDayZone: async () => state.cookie,
}));
vi.mock("@/lib/db", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db")>();
  const store = {
    getHomePayload: async () => ({
      daily: [{ day: "2026-12-18", plays: 1, uniqueTracks: 1, durationMs: 1 }],
      allTime: { plays: 1, durationMs: 1, since: "2026-01-01" },
      initialDay: "2026-12-18",
      initialTracks: [],
      tzOffsetMinutes: state.payloadTz,
      dayZone: state.dayZone,
    }),
    getCurrentHomePayload: async () => ({
      daily: [{ day: "2026-12-18", plays: 1, uniqueTracks: 1, durationMs: 1 }],
      allTime: { plays: 1, durationMs: 1, since: "2026-01-01" },
      initialDay: "2026-12-18",
      initialTracks: [],
      tzOffsetMinutes: state.payloadTz,
      dayZone: state.dayZone,
    }),
    getHistoryManifest: async () => null,
    getCaptureHealth: async () => null,
    getUserTzOffset: async () => {
      state.reads.push("getUserTzOffset");
      return 60;
    },
  };
  return { ...real, forUser: () => store, getSpotifyCooldownUntil: async () => Date.now() + 10 * 60_000 };
});

type El = ReactElement<Record<string, unknown> & { children?: unknown }>;
function all(node: unknown, out: El[] = []): El[] {
  if (Array.isArray(node)) {
    for (const n of node) all(n, out);
    return out;
  }
  if (!node || typeof node !== "object" || !("props" in node)) return out;
  const el = node as El;
  out.push(el);
  all(el.props?.children, out);
  return out;
}
const named = (root: unknown, name: string) =>
  all(root).find((e) => typeof e.type === "function" && (e.type as { name: string }).name === name);

async function home() {
  const { default: HomePage } = await import("@/app/(app)/home/page");
  return HomePage();
}

afterEach(() => {
  state.cookie = null;
  state.payloadTz = 0;
  state.dayZone = 0;
  state.reads = [];
});

describe("Home's page: the offset the server renders times on (7806-5)", () => {
  it("the cookie's offset goes to DenHome and the rate-limit notice", async () => {
    state.cookie = -300;
    state.payloadTz = -240;
    const root = await home();
    expect(named(root, "DenHome")?.props.tz).toBe(-300);
    expect(named(root, "HomeNotices")?.props.tz).toBe(-300); // RateLimitNotice's, since lane 71792
  });

  it("the cookie's zone name goes to both, with the one instant the page was rendered at (lane 72783)", async () => {
    state.cookie = "America/New_York";
    const before = Date.now();
    const root = await home();
    const [den, notices] = [named(root, "DenHome")?.props, named(root, "HomeNotices")?.props];
    expect([den?.tz, notices?.tz]).toEqual(["America/New_York", "America/New_York"]);
    expect(den?.renderedAt).toBe(notices?.renderedAt);
    expect(den?.renderedAt).toBeGreaterThanOrEqual(before);
    expect(den?.renderedAt).toBeLessThanOrEqual(Date.now());
  });

  it("with no cookie, the zone the payload's days were filed in, and no store read for it (B2, lane 72788)", async () => {
    state.payloadTz = -240;
    state.dayZone = "America/New_York";
    const root = await home();
    expect(named(root, "DenHome")?.props.tz).toBe("America/New_York");
    expect(named(root, "HomeNotices")?.props.tz).toBe("America/New_York");
    expect(state.reads).toEqual([]);
  });
});
