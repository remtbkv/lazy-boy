// Lane 70162 (hand mutants over src/app/api/): /api/cron/health says "The telemetry store being
// down makes the count unmeasurable, not zero" (src/app/api/cron/health/route.ts:33-34), and
// src/lib/health.ts:5-8 lists an unmeasurable input as unchecked, "never read as healthy". Red on
// mutant M36 (the isolation read's failure answered as `{ count: 0, newest: null }`): the reply
// then reports isolation as checked and clean while nothing was read. The real store
// (the throwaway file) holds every other input; only isolationEventsAfter is made to fail, the
// way the telemetry store on the Zenbook fails when the Funnel is down.
import { beforeEach, describe, expect, it, vi } from "vitest";

const tel = vi.hoisted(() => ({ down: false }));
vi.mock("@/lib/db", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...real,
    isolationEventsAfter: (since: string) =>
      tel.down ? Promise.reject(new Error("telemetry store unreachable")) : real.isolationEventsAfter(since),
  };
});

import { GET } from "@/app/api/cron/health/route";
import { meterFlush, setBudgetMode } from "@/lib/db";
import { rawClient, resetStore } from "./adversarial/helpers";
import { ownerStore } from "./owner-store";
import { FAR } from "./isolation/harness";

const call = () => GET(new Request("http://x/api/cron/health", { headers: { authorization: "Bearer ext-secret" } }));

// Every input measurable and healthy (tests/isolation/health.test.ts `healthy()`).
async function healthy(): Promise<void> {
  await ownerStore().setSpotifyTokens({ accessToken: "a", refreshToken: "r", expiresAt: FAR });
  const c = await rawClient();
  await c.execute({ sql: "INSERT OR REPLACE INTO meta (key, value) VALUES ('last_sync', ?)", args: [new Date().toISOString()] });
  await ownerStore().setHealthMark("daily_at", String(Date.now() - 3_600_000));
  await ownerStore().setHealthMark("quota_pace", JSON.stringify({ at: Date.now() - 3_600_000, ahead: false }));
  await setBudgetMode("normal");
  await meterFlush([{ day: new Date().toISOString().slice(0, 10), route: "/api/cron/sync", uid: "-", invocations: 1, cpuUs: 1, wallMs: 1, bytes: 0 }]);
}

describe("/api/cron/health with the isolation read failing (lane 70162, M36)", () => {
  beforeEach(async () => {
    process.env.CRON_SECRET = "zen-secret";
    process.env.CRON_SECRET_EXT = "ext-secret";
    tel.down = false;
    await resetStore();
    await healthy();
  });

  it("lists isolation as unchecked, not as checked and clean", async () => {
    tel.down = true;
    const res = await call();
    expect({ status: res.status, body: await res.json() }).toEqual({
      status: 200,
      body: { ok: true, reasons: [], unchecked: ["isolation"] },
    });
  });

  it("control: with the read answering, nothing is unchecked", async () => {
    const res = await call();
    expect(await res.json()).toEqual({ ok: true, reasons: [], unchecked: [] });
  });
});
