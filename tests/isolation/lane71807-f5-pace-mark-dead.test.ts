// Lane 71807, finding 71806-F5: a dead Turso platform token (expired, revoked, or a changed usage
// body) stops the daily chores writing the pace mark, and the health check listed `quota-pace`
// unchecked under a 200 for as long as it lasted, while both Turso budget dimensions sat
// unmeasured at `normal`. A mark that exists and is over 50 hours old (two missed daily runs; one
// is a blip) is now red `quota-pace`. Between 26 and 50 hours it stays unchecked, as
// health.test.ts pins; a mark never written (unconfigured) stays unchecked.
import { beforeEach, describe, expect, it } from "vitest";
import { GET } from "@/app/api/cron/health/route";
import { QUOTA_PACE_DEAD_MS, healthVerdict } from "@/lib/health";
import { meterFlush, setBudgetMode } from "@/lib/db";
import { resetStore } from "../adversarial/helpers";
import { ownerStore, ownerUid } from "../owner-store";
import { appDatabaseUrl, getAppMeta, setAppMeta } from "@/lib/app-db";
import { createClient } from "@libsql/client";

const HOUR = 3_600_000;
const call = async () => {
  const r = await GET(new Request("http://x/api/cron/health", { headers: { authorization: "Bearer zen-secret" } }));
  // Converge's other unchecked conditions (convention, token-key, the pingers) have no input here.
  const body = (await r.json()) as { ok: boolean; reasons: string[]; unchecked: string[] };
  return { status: r.status, body: { ...body, unchecked: body.unchecked.filter((u) => u === "quota-pace") } };
};

beforeEach(async () => {
  process.env.CRON_SECRET = "zen-secret";
  await resetStore();
  await getAppMeta("schema_version");
  const app = createClient({ url: appDatabaseUrl(), intMode: "number" });
  try {
    for (const t of ["user_tokens", "sync_state", "users"]) await app.execute(`DELETE FROM ${t}`);
    await app.execute({
      sql: `INSERT INTO users (uid, account_id, spotify_id, db_name, status, status_at, is_admin, session_epoch, invited_at)
            VALUES (?, 'acct', 'sp', 'lazyboy', 'active', 0, 1, 0, 0)`,
      args: [ownerUid()],
    });
    await app.execute({ sql: "INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (?, 'v1.x', 0, 0)", args: [ownerUid()] });
    await app.execute({ sql: "INSERT INTO sync_state (uid, state, next_probe_at, last_ok_at) VALUES (?, 'idle', 0, ?)", args: [ownerUid(), Date.now() - 2 * 60_000] });
  } finally {
    app.close();
  }
  await setAppMeta("daily_at", String(Date.now() - HOUR));
  await setBudgetMode("normal");
  await meterFlush([{ day: new Date().toISOString().slice(0, 10), route: "/api/cron/sync", uid: "-", invocations: 1, cpuUs: 1, wallMs: 1, bytes: 0 }]);
});

describe("lane 71807, 71806-F5: the pace mark stops moving", () => {
  it("is unchecked up to 50 hours and red past it", async () => {
    const mark = (ageMs: number) => ownerStore().setHealthMark("quota_pace", JSON.stringify({ at: Date.now() - ageMs, ahead: false }));
    await mark(HOUR);
    expect(await call()).toEqual({ status: 200, body: { ok: true, reasons: [], unchecked: [] } });
    await mark(49 * HOUR);
    expect(await call()).toEqual({ status: 200, body: { ok: true, reasons: [], unchecked: ["quota-pace"] } });
    await mark(51 * HOUR);
    expect(await call()).toEqual({ status: 500, body: { ok: false, reasons: ["quota-pace"], unchecked: [] } });
  });

  it("the verdict's known answers", () => {
    const base = {
      isolationEvents: 0,
      ownerCapture: { ok: true, staleForMs: 0, reason: null },
      dailyAgeMs: 0,
      quotaAhead: null,
      budgetMode: "normal",
      meterAgeMs: 0,
    } as const;
    expect(QUOTA_PACE_DEAD_MS).toBe(50 * HOUR);
    expect(healthVerdict(base)).toEqual({ ok: true, reasons: [], unchecked: ["quota-pace"] });
    expect(healthVerdict({ ...base, quotaPaceAgeMs: 50 * HOUR }).unchecked).toEqual(["quota-pace"]);
    expect(healthVerdict({ ...base, quotaPaceAgeMs: 50 * HOUR + 1 })).toEqual({ ok: false, reasons: ["quota-pace"], unchecked: [] });
    // A fresh verdict wins over the age: the route passes both only when the mark is current.
    expect(healthVerdict({ ...base, quotaAhead: false, quotaPaceAgeMs: 51 * HOUR }).ok).toBe(true);
  });
});
