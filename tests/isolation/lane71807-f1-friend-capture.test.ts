// Lane 71807, finding 71806-F1: the health check watched a friend's capture only through
// `sync_state.state = 'backoff'` (app-db.ts readHealth). A friend whose steps stop any other way
// (the deployment reading SIGNUPS as "owner", a step that outlives its lease every tick) was never
// reported. readHealth now counts every active friend who holds a token, is not paused, and has
// had no successful step for two hours (since activation when they never had one): reason
// `friend-capture`. A friend who chose Log out has no token row and stays out (RULINGS Oct 15).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta, readHealth } from "@/lib/app-db";
import { healthVerdict, isolationCount } from "@/lib/health";
import { mintUid, type Uid } from "@/lib/identity";
import { runTick } from "@/lib/sync/tick";
import { freshAppDb, seedUser } from "./harness";
import { ZEN, memoryStepStore, stubCronSecrets, tickDeps, tickSpotify, type Script } from "./tick-harness";

const A: Uid = mintUid("aaaaaaaaaaaa");
const B: Uid = mintUid("bbbbbbbbbbbb");
const NOW = Date.UTC(2026, 9, 16, 18, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;

let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
let stores: { [k: string]: ReturnType<typeof memoryStepStore> };

const healthy = (uid: string): Script => ({
  player: { trackId: `${uid}-now`, isPlaying: true, progressMs: 5_000 },
  recent: [{ trackId: `${uid}-t1`, playedAt: "2026-10-16T17:55:00.000Z" }],
});

// Everything the route feeds the verdict besides the app database, all healthy.
const healthyRest = {
  ownerCapture: { ok: true, staleForMs: 0, reason: null },
  dailyAgeMs: HOUR,
  quotaAhead: false,
  budgetMode: "normal",
  meterAgeMs: MIN,
} as const;

async function verdictAt(at: number) {
  const { app } = await readHealth(at);
  return { app, v: healthVerdict({ ...healthyRest, isolationEvents: isolationCount(app), app }) };
}

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  await seedUser(db.raw(), { uid: A, status: "active" });
  await seedUser(db.raw(), { uid: B, status: "active", admin: true });
  for (const u of [A, B]) await q("INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (:u, 'v1.x', 0, 0)", { u });
  stores = { [A]: memoryStepStore(A), [B]: memoryStepStore(B) };
  stubCronSecrets();
  vi.stubGlobal("fetch", tickSpotify({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) }).fetch);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  db.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("lane 71807, 71806-F1: a friend whose steps stop without a backoff", () => {
  it("turns the health check red (friend-capture) once the deployment stops leasing them", async () => {
    // One tick under SIGNUPS=invite: both users are served and stamped.
    await runTick(tickDeps({ now: () => NOW, stores }).deps, ZEN);
    expect((await q("SELECT last_ok_at FROM sync_state WHERE uid = :u", { u: A }))[0].last_ok_at).toBe(NOW);

    // The deployment now reads SIGNUPS as "owner": three hours of ticks, one every two minutes.
    for (let t = NOW + 2 * MIN; t <= NOW + 3 * HOUR; t += 2 * MIN) {
      await runTick(tickDeps({ now: () => t, stores, config: { signups: "owner" } }).deps, ZEN);
    }
    const end = NOW + 3 * HOUR;
    const rows = await q("SELECT uid, state, last_ok_at FROM sync_state ORDER BY uid");
    // Setup holds: the admin is still served, the friend has had no step since the first tick.
    expect(rows[1]).toMatchObject({ uid: B, last_ok_at: end });
    expect(rows[0]).toMatchObject({ uid: A, last_ok_at: NOW });
    expect(rows[0].state).not.toBe("backoff");

    const { app, v } = await verdictAt(end);
    expect(app.friendCapture).toBe(1);
    expect(v).toEqual({ ok: false, reasons: ["friend-capture"], unchecked: [] });
  });

  it("known answers: two hours is the bar; the admin, a logged-out friend and a paused one stay out", async () => {
    // A served at NOW: green just inside two hours, red just past it.
    await runTick(tickDeps({ now: () => NOW, stores }).deps, ZEN);
    expect((await verdictAt(NOW + 2 * HOUR - MIN)).v.ok).toBe(true);
    expect((await verdictAt(NOW + 2 * HOUR + MIN)).app.friendCapture).toBe(1);

    // The admin's own staleness is owner-capture's, never friend-capture's.
    await q("UPDATE sync_state SET last_ok_at = 0 WHERE uid = :u", { u: B });
    await q("UPDATE sync_state SET last_ok_at = :t WHERE uid = :u", { u: A, t: NOW + 2 * HOUR });
    expect((await verdictAt(NOW + 2 * HOUR + MIN)).app.friendCapture).toBe(0);

    // Log out deletes the token row: nobody is recording that friend on purpose.
    await q("UPDATE sync_state SET last_ok_at = 0 WHERE uid = :u", { u: A });
    expect((await verdictAt(NOW + 3 * HOUR)).app.friendCapture).toBe(1);
    await q("DELETE FROM user_tokens WHERE uid = :u", { u: A });
    expect((await verdictAt(NOW + 3 * HOUR)).app.friendCapture).toBe(0);

    // A paused friend (the runbook's pause) is not a capture fault here.
    await q("INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (:u, 'v1.x', 0, 0)", { u: A });
    await q("UPDATE sync_state SET state = 'paused' WHERE uid = :u", { u: A });
    expect((await verdictAt(NOW + 3 * HOUR)).app.friendCapture).toBe(0);
  });

  it("a friend never stepped is timed from their activation", async () => {
    const C: Uid = mintUid("cccccccccccc");
    await seedUser(db.raw(), { uid: C, status: "active", statusAt: NOW });
    await q("INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (:u, 'v1.x', 0, 0)", { u: C });
    // A and B have no sync_state row either; A (status_at 0) is counted, C only after two hours.
    expect((await verdictAt(NOW + HOUR)).app.friendCapture).toBe(1);
    expect((await verdictAt(NOW + 2 * HOUR + MIN)).app.friendCapture).toBe(2);
  });
});
