// Lane 71732, L2 of lane 71715's onboarding design (section 4, option A), as lane 71796 changed it
// (lane 71780's section 7, A8): Rem learns a request arrived from the ntfy push (the tick's `join`
// count, lane71796-tick-counts.test.ts), so createJoinRequest writes no `join-request` event and a
// stored request leaves the hourly health check green: red means a fault again, never a request.
// The refusal paths below are lane 71732's, unchanged.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJoinRequest, getAppMeta, JOIN_PENDING_CAP } from "@/lib/app-db";
import { healthVerdict } from "@/lib/health";
import { appTokenStore } from "@/lib/token-store-app";
import { freshAppDb, seedUser } from "./harness";

vi.mock("@/lib/db", async (orig) => ({
  ...(await orig<typeof import("@/lib/db")>()),
  // The budget is normal and the meter wrote a moment ago, so every red below is the app database's.
  getBudgetMode: async () => "normal",
  readMeter: async () => ({ cpuUs: 0, invocations: 1, bytes: 0, lastAt: Date.now() }),
}));
vi.mock("@/lib/capture-read", () => ({
  readCapture: async () => ({ health: { ok: true, staleForMs: 60_000, reason: null }, rpCooldownUntil: 0 }),
}));

const NOW = Date.now();
const EMAIL = "jo.friend@example.com";
const NAME = "Jo Friendly";
let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number> = {}) => (await db.raw().execute({ sql, args })).rows;
const ask = (email: string, o: { name?: string; agreed?: boolean; now?: number } = {}) =>
  createJoinRequest({ email, name: o.name ?? "", agreed: o.agreed ?? true, now: o.now ?? NOW });
const events = () => q("SELECT at, uid, code, alarmed FROM events ORDER BY id");
const health = async () => {
  const { GET } = await import("@/app/api/cron/health/route");
  const r = await GET(new Request("http://x/api/cron/health", { headers: { authorization: "Bearer zen-secret" } }));
  return { status: r.status, text: await r.text() };
};

beforeEach(async () => {
  db = freshAppDb();
  vi.stubEnv("TOKEN_KEYS", `v1:${randomBytes(32).toString("base64")}`);
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("CRON_SECRET", "zen-secret");
  vi.stubEnv("OWNER_UID", "aaaaaaaaaaaa");
  vi.spyOn(console, "error").mockImplementation(() => {});
  await appTokenStore().get("aaaaaaaaaaaa" as never);
  await getAppMeta("schema_version");
  await seedUser(db.raw(), { uid: "aaaaaaaaaaaa", status: "active", admin: true });
  await q("INSERT INTO app_meta (key, value) VALUES ('daily_at', :t)", { t: String(NOW) });
});
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("createJoinRequest writes no event (lane 71796, A8)", () => {
  it("a stored request adds no event", async () => {
    expect((await ask(EMAIL, { name: NAME })).ok).toBe(true);
    expect(await events()).toEqual([]);
  });

  it("a refused request adds none: duplicate, terms, bad e-mail, too long a name, shut door, the hourly cap, the waiting cap", async () => {
    expect((await ask(EMAIL)).ok).toBe(true);
    const refusals = [
      await ask(EMAIL),
      await ask("other@example.com", { agreed: false }),
      await ask("not-an-address"),
      await ask("long@example.com", { name: "n".repeat(81) }),
    ];
    vi.stubEnv("SIGNUPS", "owner");
    refusals.push(await ask("shut@example.com"));
    vi.stubEnv("SIGNUPS", "invite");
    expect(refusals.map((r) => (r.ok ? "ok" : r.reason))).toEqual(["duplicate", "terms", "email", "name", "closed"]);
    expect(await events()).toHaveLength(0);

    // Four more stored this hour (five in all), then the sixth is refused as busy.
    for (let i = 0; i < 4; i++) expect((await ask(`f${i}@example.com`)).ok).toBe(true);
    expect(await ask("sixth@example.com")).toEqual({ ok: false, reason: "busy" });
    expect(await events()).toHaveLength(0);

    // An hour later the queue holds JOIN_PENDING_CAP requests: refused as waiting, no event.
    const later = NOW + 2 * 3_600_000;
    for (let i = 0; i < JOIN_PENDING_CAP - 5; i++) expect((await ask(`g${i}@example.com`, { now: later })).ok).toBe(true);
    expect(await ask("ninth@example.com", { now: later })).toEqual({ ok: false, reason: "waiting" });
    expect(await events()).toHaveLength(0);
  });
});

describe("the health check after a request (lane 71796, A8)", () => {
  it("a stray join-request event, as an older build wrote, reads as the generic `event`", () => {
    const base = { isolationEvents: 0, ownerCapture: null, dailyAgeMs: 0, quotaAhead: false, budgetMode: "normal" as const, meterAgeMs: 0 };
    const app = (events: Record<string, number>) => ({ events, stuckDeletions: 0, reconnect: 0, backoff: 0, friendCapture: 0, removed: 0 });
    expect(healthVerdict({ ...base, app: app({ "join-request": 1 }) }).reasons).toEqual(["event"]);
    expect(healthVerdict({ ...base, app: app({ "join-request": 0 }) }).reasons).toEqual([]);
  });

  it("a stored request leaves the health check green; nothing about the person anywhere", async () => {
    expect((await health()).status).toBe(200);
    expect((await ask(EMAIL, { name: NAME })).ok).toBe(true);
    const after = await health();
    expect(after.status).toBe(200);
    for (const s of [EMAIL, "jo.friend", NAME]) expect(after.text).not.toContain(s);
    expect(await q("SELECT value FROM app_meta WHERE key LIKE 'health_red:%'")).toEqual([]);
  });

  it("a refused request leaves the health check green", async () => {
    expect((await ask(EMAIL, { agreed: false })).ok).toBe(false);
    expect((await health()).status).toBe(200);
  });
});
