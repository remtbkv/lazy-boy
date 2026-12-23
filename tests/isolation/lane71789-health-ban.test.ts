// Lane 71789, finding 71784 F3: a recently-played ban turns the hourly health check red. During a
// QUOTA_EXCEEDED ban (`app_meta` `cooldown:recently-played`) every step makes no harvest, answers
// "ok" and stamps last_ok_at, so the owner's capture read green and /api/cron/health answered
// {"ok":true} each hour while every user's plays past their last 50 were being lost.
import { beforeEach, describe, expect, it } from "vitest";
import { healthVerdict } from "@/lib/health";
import { GET } from "@/app/api/cron/health/route";
import { meterFlush, setBudgetMode } from "@/lib/db";
import { resetStore } from "../adversarial/helpers";
import { ownerStore, ownerUid } from "../owner-store";
import { appDatabaseUrl, extendCooldown, getAppMeta, setAppMeta } from "@/lib/app-db";
import { createClient } from "@libsql/client";

const healthy = { ok: true, staleForMs: 60_000, reason: null } as const;
const base = { isolationEvents: 0, ownerCapture: healthy, dailyAgeMs: 0, quotaAhead: false, budgetMode: "normal" as const, meterAgeMs: 0 };

describe("healthVerdict: the recently-played bucket's cooldown", () => {
  it("red while it has time left, green once it has lapsed or when none is stored", () => {
    expect(healthVerdict({ ...base, rpCooldownLeftMs: 1 })).toEqual({ ok: false, reasons: ["spotify-ban"], unchecked: [] });
    expect(healthVerdict({ ...base, rpCooldownLeftMs: 30 * 60_000 }).reasons).toEqual(["spotify-ban"]);
    expect(healthVerdict({ ...base, rpCooldownLeftMs: 0 })).toEqual({ ok: true, reasons: [], unchecked: [] });
    expect(healthVerdict({ ...base, rpCooldownLeftMs: -60_000 }).ok).toBe(true);
  });
});

describe("/api/cron/health during a ban", () => {
  const call = async () => {
    const r = await GET(new Request("http://x/api/cron/health", { headers: { authorization: "Bearer ext-secret" } }));
    return { status: r.status, body: (await r.json()) as { ok: boolean; reasons: string[]; unchecked: string[] } };
  };

  beforeEach(async () => {
    process.env.CRON_SECRET = "zen-secret";
    process.env.CRON_SECRET_EXT = "ext-secret";
    await resetStore();
    await getAppMeta("schema_version");
    // The owner's capture green: a token row and a successful step two minutes ago, as every
    // step during a ban leaves it.
    const app = createClient({ url: appDatabaseUrl(), intMode: "number" });
    try {
      for (const t of ["user_tokens", "sync_state", "users"]) await app.execute(`DELETE FROM ${t}`);
      await app.execute({
        sql: `INSERT INTO users (uid, account_id, spotify_id, db_name, status, status_at, is_admin, session_epoch, invited_at)
              VALUES (?, 'acct', 'sp', 'lazyboy', 'active', 0, 1, 0, 0)`,
        args: [ownerUid()],
      });
      await app.execute({ sql: "INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (?, 'v1.x', 0, 0)", args: [ownerUid()] });
      await app.execute({ sql: "INSERT INTO sync_state (uid, state, next_probe_at, last_ok_at) VALUES (?, 'idle', 0, ?)", args: [ownerUid(), Date.now() - 120_000] });
    } finally {
      app.close();
    }
    await setAppMeta("daily_at", String(Date.now() - 3_600_000));
    await ownerStore().setHealthMark("quota_pace", JSON.stringify({ at: Date.now() - 3_600_000, ahead: false }));
    await setBudgetMode("normal");
    await meterFlush([{ day: new Date().toISOString().slice(0, 10), route: "/api/cron/sync", uid: "-", invocations: 1, cpuUs: 1, wallMs: 1, bytes: 0 }]);
  });

  it("is red with spotify-ban while the stored cooldown runs, and not once it has lapsed", async () => {
    expect((await call()).body.reasons).not.toContain("spotify-ban");
    await extendCooldown("recently-played", Date.now() + 20 * 60_000);
    const red = await call();
    expect(red.status).toBe(500);
    expect(red.body.reasons).toContain("spotify-ban");
    expect(JSON.stringify(red.body)).not.toContain(ownerUid());

    await setAppMeta("cooldown:recently-played", String(Date.now() - 60_000));
    expect((await call()).body.reasons).not.toContain("spotify-ban");
  });

  it("the player bucket's cooldown alone is not this reason", async () => {
    await extendCooldown("player", Date.now() + 20 * 60_000);
    expect((await call()).body.reasons).not.toContain("spotify-ban");
  });
});
