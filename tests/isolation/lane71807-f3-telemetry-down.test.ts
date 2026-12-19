// Lane 71807, finding 71806-F3: the telemetry store (sqld on the Zenbook) unreachable was never
// red. The health route read the meter with `.catch(() => null)`, which listed `meter` as
// unchecked under a 200, so three outages of 7.6 to 13.8 hours (Oct 31, Nov 5-6, Nov 7) sent
// nothing. The route now keeps `app_meta.telemetry_down_since` (written at the first check the
// meter read fails, deleted at the first that answers) and answers `telemetry` once the store has
// failed for 50 minutes, so the second failed hourly check in a row is red.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta } from "@/lib/app-db";
import { TELEMETRY_DOWN_MS, healthVerdict } from "@/lib/health";
import { freshAppDb, seedUser } from "./harness";

const meter = vi.hoisted(() => ({ down: false }));
vi.mock("@/lib/db", async (orig) => ({
  ...(await orig<typeof import("@/lib/db")>()),
  getBudgetMode: async () => "normal",
  readBudgetDay: async () => [],
  readMeter: async () => {
    if (meter.down) throw new Error("telemetry down");
    return { cpuUs: 0, invocations: 1, bytes: 0, lastAt: Date.now() };
  },
}));
vi.mock("@/lib/capture-read", () => ({
  readCapture: async () => ({ health: { ok: true, staleForMs: 60_000, reason: null }, rpCooldownUntil: 0 }),
}));

const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 7, 12, 17);
let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
const callAt = async (at: number) => {
  vi.setSystemTime(at);
  const { GET } = await import("@/app/api/cron/health/route");
  const r = await GET(new Request("http://x/api/cron/health", { headers: { authorization: "Bearer zen-secret" } }));
  return { status: r.status, body: await r.json() };
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T0);
  meter.down = false;
  db = freshAppDb();
  await getAppMeta("schema_version");
  vi.stubEnv("CRON_SECRET", "zen-secret");
  vi.stubEnv("OWNER_UID", "aaaaaaaaaaaa");
  vi.spyOn(console, "error").mockImplementation(() => {});
  await seedUser(db.raw(), { uid: "aaaaaaaaaaaa", status: "active", admin: true });
  await q("INSERT INTO app_meta (key, value) VALUES ('daily_at', :t)", { t: String(T0) });
});
afterEach(() => {
  vi.useRealTimers();
  db.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("lane 71807, 71806-F3: the telemetry store unreachable", () => {
  it("is red at the second failed hourly check, clears when it answers, and a short gap stays green", async () => {
    expect((await callAt(T0)).status).toBe(200);

    // The Zenbook goes off: the first failed check marks the time, still green (one check is a blip).
    meter.down = true;
    const first = await callAt(T0 + 60 * MIN);
    expect(first.status).toBe(200);
    expect(first.body.unchecked).toContain("meter");
    expect(await getAppMeta("telemetry_down_since")).toBe(String(T0 + 60 * MIN));

    // An hour on, still down: red, `telemetry`. The mark keeps its first time.
    const second = await callAt(T0 + 120 * MIN);
    expect(second.status).toBe(500);
    expect(second.body.reasons).toEqual(["telemetry"]);
    expect(await getAppMeta("telemetry_down_since")).toBe(String(T0 + 60 * MIN));

    // It answers again: green, and the mark is gone, so the next outage is timed afresh.
    meter.down = false;
    expect((await callAt(T0 + 180 * MIN)).status).toBe(200);
    expect(await getAppMeta("telemetry_down_since")).toBeNull();
    meter.down = true;
    expect((await callAt(T0 + 240 * MIN)).status).toBe(200);
  });

  it("the verdict's known answers", () => {
    const base = {
      isolationEvents: 0,
      ownerCapture: { ok: true, staleForMs: 0, reason: null },
      dailyAgeMs: 0,
      quotaAhead: false,
      budgetMode: "normal",
      meterAgeMs: null,
    } as const;
    expect(TELEMETRY_DOWN_MS).toBe(50 * MIN);
    expect(healthVerdict(base).reasons).toEqual([]);
    expect(healthVerdict({ ...base, telemetryDownMs: 50 * MIN }).ok).toBe(true);
    expect(healthVerdict({ ...base, telemetryDownMs: 50 * MIN + 1 }).reasons).toEqual(["telemetry"]);
  });
});
