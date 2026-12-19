// Lane 70630 (hand mutants over the cron routes): what /api/cron/health promises in its own comments,
// src/lib/health.ts and docs/GOTCHAS.md, and no test held. A 500 is cron-job.org's failure e-mail,
// so each row pins a status or a reasons list Rem's inbox depends on:
//   H01  OWNER_UID unset answers 500 `reasons: ["store"]` (GOTCHAS.md "`OWNER_UID` unset ... the
//        health check answers 500 with `reasons: ["store"]`");
//   H02  the store not answering answers 500 `reasons: ["store"]` ("A store did not answer: that is
//        itself a reason to wake Rem");
//   H09  the meter read failing (telemetry down) lists the meter unchecked, never red (health.ts
//        "telemetry down = unchecked").
// Lane 71710 (converge/final): on production's route. H03 (an unreported isolation event 30 hours
// old) and H04 (a failed isolation_seen write) pinned main's isolation_seen mark and its 48-hour
// window, which production replaced with the app database's events rows marked alarmed in the same
// batch that reads them (app-db.ts readHealth); tests/isolation/health.test.ts holds that. The
// healthy seed is production's: the admin's users row, a token row, a recent step, the daily stamp
// in app_meta. The owner's capture read is the store read H02 fails.
import { createClient } from "@libsql/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const f = vi.hoisted(() => ({ captureDown: false, meterDown: false }));
vi.mock("@/lib/db", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...real,
    readMeter: (fromDay: string) =>
      f.meterDown ? Promise.reject(new Error("telemetry store unreachable")) : real.readMeter(fromDay),
  };
});
vi.mock("@/lib/capture-read", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/capture-read")>();
  return {
    ...real,
    readCapture: (...a: Parameters<typeof real.readCapture>) =>
      f.captureDown ? Promise.reject(new Error("core store unreachable")) : real.readCapture(...a),
  };
});

import { GET } from "@/app/api/cron/health/route";
import { appDatabaseUrl, getAppMeta, setAppMeta } from "@/lib/app-db";
import { meterFlush, setBudgetMode } from "@/lib/db";
import { resetStore } from "./adversarial/helpers";
import { ownerStore, ownerUid } from "./owner-store";

const call = () => GET(new Request("http://x/api/cron/health", { headers: { authorization: "Bearer ext-secret" } }));
const answer = async () => {
  const res = await call();
  return { status: res.status, body: await res.json() };
};

// Every input measurable and healthy (tests/isolation/health.test.ts `healthy()`).
async function healthy(): Promise<void> {
  await getAppMeta("schema_version"); // the first open creates the app database
  const app = createClient({ url: appDatabaseUrl(), intMode: "number" });
  try {
    for (const t of ["user_tokens", "sync_state", "users", "events"]) await app.execute(`DELETE FROM ${t}`);
    await app.execute({
      sql: `INSERT INTO users (uid, account_id, spotify_id, db_name, status, status_at, is_admin, session_epoch, invited_at)
            VALUES (?, 'acct', 'sp', 'lazyboy', 'active', 0, 1, 0, 0)`,
      args: [ownerUid()],
    });
    await app.execute({ sql: "INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (?, 'v1.x', 0, 0)", args: [ownerUid()] });
    await app.execute({
      sql: "INSERT INTO sync_state (uid, state, next_probe_at, last_ok_at) VALUES (?, 'idle', 0, ?)",
      args: [ownerUid(), Date.now() - 2 * 60_000],
    });
  } finally {
    app.close();
  }
  await setAppMeta("daily_at", String(Date.now() - 3_600_000));
  await ownerStore().setHealthMark("quota_pace", JSON.stringify({ at: Date.now() - 3_600_000, ahead: false }));
  // The daily convention check's last result, and both pingers a minute ago (lane 71789, 71784 F5/F6).
  await ownerStore().setHealthMark(
    "played_at_convention",
    JSON.stringify({ pairs: 30, later: 20, earlier: 1, inverted: false, at: new Date(Date.now() - 3_600_000).toISOString() }),
  );
  await setAppMeta("tick_at:zenbook", String(Date.now() - 60_000));
  await setAppMeta("tick_at:ext", String(Date.now() - 60_000));
  await setBudgetMode("normal");
  await meterFlush([{ day: new Date().toISOString().slice(0, 10), route: "/api/cron/sync", uid: "-", invocations: 1, cpuUs: 1, wallMs: 1, bytes: 0 }]);
}

describe("/api/cron/health, the promises no test held (lane 70630)", () => {
  beforeEach(async () => {
    process.env.CRON_SECRET = "zen-secret";
    process.env.CRON_SECRET_EXT = "ext-secret";
    // A first key, so 71765's token-key count (71736 F5) is measured, as health-4a.test.ts does.
    vi.stubEnv("TOKEN_KEYS", `v1:${Buffer.alloc(32).toString("base64")}`);
    Object.assign(f, { captureDown: false, meterDown: false });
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

  it("H09: the meter read failing lists the meter unchecked, not red", async () => {
    f.meterDown = true;
    expect(await answer()).toEqual({ status: 200, body: { ok: true, reasons: [], unchecked: ["meter"] } });
  });

  it("control: every input answering, green and nothing unchecked", async () => {
    expect(await answer()).toEqual({ status: 200, body: { ok: true, reasons: [], unchecked: [] } });
  });
});
