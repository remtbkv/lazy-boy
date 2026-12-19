// Lane 70149, finding 70143-1 (ported from lane 70143's red test). After 3989d0f fetchOrgUsage
// (src/lib/usage-check.ts) threw on a 200 without `organization.usage`, but a `usage` that is
// present and holds no `rows_read` (`{}`, an array, renamed keys) still passed its type check,
// runUsageCheck read every dimension as `Number(usage[key]) || 0`, the daily chore recorded
// `quota_pace` {ahead: false} and the health check counted Turso's pace as checked and green.
// fetchOrgUsage now throws unless `usage.rows_read` is a finite number.
//
// Turso's platform API is a stubbed fetch; the store is the simulated local file. No network.
import { beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => {
  process.env.TURSO_PLATFORM_TOKEN = "platform-token";
  process.env.TURSO_ORG = "org";
  const state = { orgBody: {} as unknown };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (u.startsWith("https://api.turso.tech/")) {
      if (u.includes("/databases/")) return new Response("{}", { status: 500 });
      return Response.json(state.orgBody);
    }
    return realFetch(input, init);
  }) as typeof fetch;
  return state;
});

vi.mock("@/lib/after-response", () => ({ afterResponse: () => {} }));

import { fetchOrgUsage } from "@/lib/usage-check";
import { GET as daily } from "@/app/api/cron/daily/route";
import { GET as health } from "@/app/api/cron/health/route";
import { resetStore } from "./adversarial/helpers";
import { seedAdmin } from "./lane71710-admin-seed";
import { ownerStore } from "./owner-store";

const authed = { authorization: "Bearer zen-secret" };

async function dailyThenHealth() {
  const res = await daily(new Request("http://x/api/cron/daily", { headers: authed }));
  const body = (await res.json()) as { chores: Record<string, string> };
  const marks = await ownerStore().getHealthMarks();
  const h = (await (
    await health(new Request("http://x/api/cron/health", { headers: authed }))
  ).json()) as { unchecked: string[] };
  return { chore: body.chores.runUsageCheck, pace: marks.quota_pace, unchecked: h.unchecked };
}

beforeEach(async () => {
  process.env.CRON_SECRET = "zen-secret";
  api.orgBody = {};
  await resetStore();
  await seedAdmin(); // lane 71710: production's routes reach the owner through the admin row
});

describe("70143-1: a usage object without a numeric rows_read is not a measurement", () => {
  it("control: the documented shape records a pace verdict and health counts quota-pace checked", async () => {
    api.orgBody = { organization: { usage: { rows_read: 1_000, rows_written: 10, storage_bytes: 5 } } };
    const r = await dailyThenHealth();
    expect(r.chore).toBe("ok");
    expect(JSON.parse(r.pace as string)).toMatchObject({ ahead: false });
    expect(r.unchecked).not.toContain("quota-pace");
  });

  it("control: rows_read 0 is a measurement, read as it is", async () => {
    api.orgBody = { organization: { usage: { rows_read: 0 } } };
    await expect(fetchOrgUsage()).resolves.toEqual({ rows_read: 0 });
  });

  it("control: a missing usage field (3989d0f) stays unchecked", async () => {
    api.orgBody = { organization: {} };
    const r = await dailyThenHealth();
    expect(r.pace).toBeNull();
    expect(r.unchecked).toContain("quota-pace");
  });

  for (const [name, usage] of [
    ["an empty object", {}],
    ["an array", []],
    ["renamed keys", { rowsRead: 600_000_000, rowsWritten: 20_000_000 }],
    ["rows_read as a string", { rows_read: "1000" }],
    ["rows_read null", { rows_read: null }],
  ] as const) {
    it(`${name}: fetchOrgUsage rejects, no pace verdict, quota-pace unchecked`, async () => {
      api.orgBody = { organization: { usage } };
      await expect(fetchOrgUsage(), "fetchOrgUsage read a usage body with no rows_read").rejects.toThrow(
        /rows_read/,
      );
      const r = await dailyThenHealth();
      expect(r.chore).toMatch(/rows_read/);
      expect(r.pace, "a pace verdict was recorded from a usage body with no rows_read").toBeNull();
      expect(r.unchecked).toContain("quota-pace");
    });
  }
});
