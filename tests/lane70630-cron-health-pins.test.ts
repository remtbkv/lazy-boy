// Lane 70630 (hand mutants over the cron routes): what /api/cron/health promises in its own comments,
// src/lib/health.ts and docs/GOTCHAS.md, and no test held. A 500 is cron-job.org's failure e-mail
// (:1-2), so each row pins a status or a reasons list Rem's inbox depends on. Green at HEAD, red on
// one mutant of src/app/api/cron/health/route.ts:
//   H01  OWNER_UID unset answers 500 `reasons: ["store"]` (GOTCHAS.md "`OWNER_UID` unset ... the
//        health check answers 500 with `reasons: ["store"]`");
//   H02  the store not answering answers 500 `reasons: ["store"]` (:29 "The store did not answer:
//        that is itself a reason to wake Rem");
//   H03  an unreported isolation event 30 hours old still turns it red (:13-14, the 48-hour bound);
//   H04  a failed isolation_seen write still answers the red verdict with its reasons;
//   H09  the meter read failing (telemetry down) lists the meter unchecked, never red (health.ts:16-17
//        "telemetry down = unchecked").
// The real store (the throwaway file) holds every input; only the reads named are made to fail.
import { beforeEach, describe, expect, it, vi } from "vitest";

const f = vi.hoisted(() => ({ captureDown: false, seenWriteDown: false, meterDown: false }));
vi.mock("@/lib/db", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...real,
    readMeter: (fromDay: string) =>
      f.meterDown ? Promise.reject(new Error("telemetry store unreachable")) : real.readMeter(fromDay),
    forUser: (uid: Parameters<typeof real.forUser>[0]) => {
      const store = real.forUser(uid);
      return {
        ...store,
        getCaptureHealth: () =>
          f.captureDown ? Promise.reject(new Error("core store unreachable")) : store.getCaptureHealth(),
        setHealthMark: (key: Parameters<typeof store.setHealthMark>[0], value: string) =>
          f.seenWriteDown && key === "isolation_seen"
            ? Promise.reject(new Error("core store unreachable"))
            : store.setHealthMark(key, value),
      };
    },
  };
});

import { GET } from "@/app/api/cron/health/route";
import { meterFlush, setBudgetMode } from "@/lib/db";
import { reportIsolation } from "@/lib/isolation";
import { rawClient, resetStore } from "./adversarial/helpers";
import { ownerStore } from "./owner-store";
import { FAR } from "./isolation/harness";

const call = () => GET(new Request("http://x/api/cron/health", { headers: { authorization: "Bearer ext-secret" } }));
const answer = async () => {
  const res = await call();
  return { status: res.status, body: await res.json() };
};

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

describe("/api/cron/health, the promises no test held (lane 70630)", () => {
  beforeEach(async () => {
    process.env.CRON_SECRET = "zen-secret";
    process.env.CRON_SECRET_EXT = "ext-secret";
    Object.assign(f, { captureDown: false, seenWriteDown: false, meterDown: false });
    await resetStore();
    await healthy();
  }, 60_000);

  it("H01: with no owner configured it answers 500 reasons [store], the e-mail", async () => {
    const owner = process.env.OWNER_UID;
    delete process.env.OWNER_UID;
    try {
      expect(await answer()).toEqual({ status: 500, body: { ok: false, reasons: ["store"] } });
    } finally {
      process.env.OWNER_UID = owner;
    }
  });

  it("H02: the store not answering is 500 reasons [store], the e-mail", async () => {
    f.captureDown = true;
    expect(await answer()).toEqual({ status: 500, body: { ok: false, reasons: ["store"] } });
  });

  it("H03: an unreported isolation event 30 hours old still turns it red", async () => {
    await reportIsolation("cache-stamp");
    const c = await rawClient();
    await c.execute({
      sql: "UPDATE client_metrics SET ts = ? WHERE event = 'isolation'",
      args: [new Date(Date.now() - 30 * 3_600_000).toISOString()],
    });
    expect(await answer()).toEqual({ status: 500, body: { ok: false, reasons: ["isolation"], unchecked: [] } });
  });

  it("H04: an isolation_seen write that fails still answers the red verdict and its reasons", async () => {
    await reportIsolation("cache-stamp");
    f.seenWriteDown = true;
    expect(await answer()).toEqual({ status: 500, body: { ok: false, reasons: ["isolation"], unchecked: [] } });
  });

  it("H09: the meter read failing lists the meter unchecked, not red", async () => {
    f.meterDown = true;
    expect(await answer()).toEqual({ status: 200, body: { ok: true, reasons: [], unchecked: ["meter"] } });
  });

  it("control: every input answering, green and nothing unchecked", async () => {
    expect(await answer()).toEqual({ status: 200, body: { ok: true, reasons: [], unchecked: [] } });
  });
});
