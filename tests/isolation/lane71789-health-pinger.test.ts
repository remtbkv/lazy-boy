// Lane 71789, finding 71784 F6: each pinger stamps its own time, and the hourly health check is red
// when either has been quiet for over 30 minutes. One `tick_at` served both, so with the Zenbook
// off (or cron-job.org's job disabled) the app ran on the other pinger with no e-mail, and the
// first alarm came 30 minutes after the second one stopped too.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { healthVerdict, PINGER_QUIET_MS } from "@/lib/health";
import { GET } from "@/app/api/cron/health/route";
import { meterFlush, setBudgetMode } from "@/lib/db";
import { resetStore } from "../adversarial/helpers";
import { ownerStore, ownerUid } from "../owner-store";
import { appDatabaseUrl, getAppMeta, readHealth, setAppMeta, stampTick } from "@/lib/app-db";
import { runTick } from "@/lib/sync/tick";
import { createClient } from "@libsql/client";
import { EXT, ZEN, memoryStepStore, tickDeps } from "./tick-harness";

const healthy = { ok: true, staleForMs: 60_000, reason: null } as const;
const base = { isolationEvents: 0, ownerCapture: healthy, dailyAgeMs: 0, quotaAhead: false, budgetMode: "normal" as const, meterAgeMs: 0 };
const MIN = 60_000;

describe("healthVerdict: each pinger's last tick", () => {
  it("red for the one quiet over 30 minutes, unchecked for one never stamped, silent when not given", () => {
    expect(PINGER_QUIET_MS).toBe(30 * MIN);
    expect(healthVerdict({ ...base, pingerAgeMs: { zenbook: 2 * MIN, ext: MIN } })).toEqual({ ok: true, reasons: [], unchecked: [] });
    expect(healthVerdict({ ...base, pingerAgeMs: { zenbook: 30 * MIN, ext: 30 * MIN } }).ok).toBe(true);
    expect(healthVerdict({ ...base, pingerAgeMs: { zenbook: 30 * MIN + 1, ext: MIN } })).toEqual({ ok: false, reasons: ["pinger-zenbook"], unchecked: [] });
    expect(healthVerdict({ ...base, pingerAgeMs: { zenbook: MIN, ext: 3 * 60 * MIN } }).reasons).toEqual(["pinger-ext"]);
    expect(healthVerdict({ ...base, pingerAgeMs: { zenbook: 31 * MIN, ext: 31 * MIN } }).reasons).toEqual(["pinger-zenbook", "pinger-ext"]);
    expect(healthVerdict({ ...base, pingerAgeMs: { zenbook: null, ext: MIN } })).toEqual({ ok: true, reasons: [], unchecked: ["pinger-zenbook"] });
    expect(healthVerdict(base)).toEqual({ ok: true, reasons: [], unchecked: [] });
  });
});

describe("the per-pinger stamp and /api/cron/health", () => {
  const call = async () => {
    const r = await GET(new Request("http://x/api/cron/health", { headers: { authorization: "Bearer ext-secret" } }));
    return { status: r.status, body: (await r.json()) as { ok: boolean; reasons: string[]; unchecked: string[] } };
  };

  beforeEach(async () => {
    vi.stubEnv("CRON_SECRET", "zen-secret");
    vi.stubEnv("CRON_SECRET_EXT", "ext-secret");
    await resetStore();
    await getAppMeta("schema_version");
    const app = createClient({ url: appDatabaseUrl(), intMode: "number" });
    try {
      for (const t of ["user_tokens", "sync_state", "users"]) await app.execute(`DELETE FROM ${t}`);
      await app.execute("DELETE FROM app_meta WHERE key LIKE 'tick_at%'");
      await app.execute({
        sql: `INSERT INTO users (uid, account_id, spotify_id, db_name, status, status_at, is_admin, session_epoch, invited_at)
              VALUES (?, 'acct', 'sp', 'lazyboy', 'active', 0, 1, 0, 0)`,
        args: [ownerUid()],
      });
      await app.execute({ sql: "INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (?, 'v1.x', 0, 0)", args: [ownerUid()] });
      await app.execute({ sql: "INSERT INTO sync_state (uid, state, next_probe_at, last_ok_at) VALUES (?, 'idle', ?, ?)", args: [ownerUid(), Date.now() + 3_600_000, Date.now() - 120_000] });
    } finally {
      app.close();
    }
    await setAppMeta("daily_at", String(Date.now() - 3_600_000));
    await ownerStore().setHealthMark("quota_pace", JSON.stringify({ at: Date.now() - 3_600_000, ahead: false }));
    await setBudgetMode("normal");
    await meterFlush([{ day: new Date().toISOString().slice(0, 10), route: "/api/cron/sync", uid: "-", invocations: 1, cpuUs: 1, wallMs: 1, bytes: 0 }]);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("a pinger's stamp lands even when the shared 45-second stamp refuses its tick", async () => {
    const now = Date.now();
    expect(await stampTick(now, 45_000, "zenbook")).toBe(true);
    expect(await stampTick(now + 10_000, 45_000, "ext")).toBe(false); // a recent tick: no tick
    expect(await getAppMeta("tick_at")).toBe(String(now));
    expect(await getAppMeta("tick_at:zenbook")).toBe(String(now));
    expect(await getAppMeta("tick_at:ext")).toBe(String(now + 10_000)); // but it did reach the app
    expect((await readHealth(now + 20_000)).pingers).toEqual({ zenbook: now, ext: now + 10_000 });
  });

  it("each caller of the tick stamps its own key", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const stores = { [ownerUid()]: memoryStepStore(ownerUid()) };
    const now = Date.now();
    const zen = tickDeps({ now: () => now, stores, config: { signups: "owner" } });
    await runTick(zen.deps, ZEN);
    expect(await getAppMeta("tick_at:zenbook")).toBe(String(now));
    expect(await getAppMeta("tick_at:ext")).toBeNull();
    const ext = tickDeps({ now: () => now + MIN, stores, config: { signups: "owner" } });
    await runTick(ext.deps, EXT);
    await Promise.allSettled(ext.afters);
    expect(await getAppMeta("tick_at:ext")).toBe(String(now + MIN));
  });

  it("the check is red for the pinger quiet over 30 minutes, green while both tick", async () => {
    const now = Date.now();
    await setAppMeta("tick_at:zenbook", String(now - 2 * MIN));
    await setAppMeta("tick_at:ext", String(now - MIN));
    const green = await call();
    expect(green.body.reasons).toEqual([]);
    expect(green.body.unchecked).not.toContain("pinger-zenbook");

    await setAppMeta("tick_at:zenbook", String(now - 31 * MIN));
    const red = await call();
    expect(red.status).toBe(500);
    expect(red.body.reasons).toEqual(["pinger-zenbook"]);
  });
});
