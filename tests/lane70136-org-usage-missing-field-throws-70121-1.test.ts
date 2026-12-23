// Lane 70136, finding 70121-1 (ported from lane 70121's red test). fetchOrgUsage
// (src/lib/usage-check.ts) answered `{}` when Turso's 200 body had no `organization.usage`, so
// runUsageCheck read every dimension as 0, the daily chore (/api/cron/daily) recorded
// `quota_pace` {ahead: false}, and the hourly health check (/api/cron/health) counted Turso's
// pace as checked and green while nothing was measured. health.ts: "An input that cannot be
// measured is null and listed as unchecked, never read as healthy".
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

describe("70121-1: a usage body without organization.usage is not a measurement", () => {
  it("control: the documented shape is read", async () => {
    api.orgBody = { organization: { usage: { rows_read: 1_000 } } };
    await expect(fetchOrgUsage()).resolves.toEqual({ rows_read: 1_000 });
  });

  it("control: the documented shape records a pace verdict and health counts quota-pace checked", async () => {
    api.orgBody = { organization: { usage: { rows_read: 1_000 } } };
    const r = await dailyThenHealth();
    expect(r.pace, "no pace verdict from a documented usage body").not.toBeNull();
    expect(JSON.parse(r.pace as string)).toMatchObject({ ahead: false });
    expect(r.unchecked).not.toContain("quota-pace");
  });

  it("a 200 without the field rejects, as unreachable or refused does", async () => {
    await expect(fetchOrgUsage(), "fetchOrgUsage read an empty body as zero usage").rejects.toThrow(
      /organization\.usage/,
    );
    api.orgBody = { organization: {} };
    await expect(fetchOrgUsage()).rejects.toThrow(/organization\.usage/);
    api.orgBody = { organization: { usage: null } };
    await expect(fetchOrgUsage()).rejects.toThrow(/organization\.usage/);
  });

  it("the daily chores then record no pace verdict, and the health check lists quota-pace unchecked", async () => {
    const r = await dailyThenHealth();
    expect(r.chore).toMatch(/organization\.usage/);
    expect(r.pace, "a pace verdict was recorded from an empty usage body").toBeNull();
    expect(r.unchecked).toContain("quota-pace");
  });
});
