// Lane 71803, finding 6 of lane 71802's audit: PLAN §12.5's restore runbook pauses a user (`sync_state.state =
// 'paused'`) before it moves `users.db_name`. A step that held the lease at that moment must not undo the pause at
// its release, and a friend left paused must reach the health check.
import { afterEach, beforeEach, expect, it } from "vitest";
import * as app from "@/lib/app-db";
import { freshAppDb, seedUser } from "./harness";

const A = "aaaaaaaaaaaa";
const ADMIN = "rrrrrrrrrrrr";
const NOW = Date.UTC(2026, 11, 19, 8, 0);
let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number | null> = {}) =>
  (await db.raw().execute({ sql, args })).rows;

beforeEach(async () => {
  db = freshAppDb();
  await app.getAppMeta("schema_version");
  await seedUser(db.raw(), { uid: ADMIN, status: "active", admin: true });
  await seedUser(db.raw(), { uid: A, status: "active" });
  await q("INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (:u, 'v1.blob-A', 99, 1)", { u: A });
});
afterEach(() => db.close());

it("a step in flight when the runbook pauses a user leaves the pause standing", async () => {
  const c = await app.claimDueUsers({ tick: "t1", now: NOW, signups: "invite" });
  expect(c.users.map((u) => u.uid)).toContain(A);
  await q("UPDATE sync_state SET state = 'paused' WHERE uid = :u", { u: A });
  const landed = await app.releaseLease(A, "t1", NOW + 20_000, {
    state: "active",
    nextProbeAt: NOW + 120_000,
    failures: 0,
    lastError: null,
    lastOkAt: NOW + 20_000,
    lastHarvestAt: null,
  });
  expect(landed).toBe(true);
  const row = (await q("SELECT state, lease_owner, last_ok_at FROM sync_state WHERE uid = :u", { u: A }))[0];
  // The release still lands its counters and frees the lease; only the state is kept.
  expect({ state: row.state, owner: row.lease_owner, ok: Number(row.last_ok_at) }).toEqual({
    state: "paused",
    owner: null,
    ok: NOW + 20_000,
  });
  const next = await app.claimDueUsers({ tick: "t2", now: NOW + 120_000, signups: "invite" });
  expect(next.users.some((u) => u.uid === A)).toBe(false);
});

it("a release without a pause still writes the step's state", async () => {
  await app.claimDueUsers({ tick: "t1", now: NOW, signups: "invite" });
  await app.releaseLease(A, "t1", NOW + 20_000, {
    state: "backoff",
    nextProbeAt: NOW + 120_000,
    failures: 1,
    lastError: "x",
    lastOkAt: null,
    lastHarvestAt: null,
  });
  expect((await q("SELECT state FROM sync_state WHERE uid = :u", { u: A }))[0].state).toBe("backoff");
});

it("a friend left paused over six hours shows in the health check, a fresh pause does not", async () => {
  await q("INSERT INTO sync_state (uid, state, next_probe_at, last_ok_at) VALUES (:u, 'paused', :at, :at)", { u: A, at: NOW });
  expect((await app.readHealth(NOW + 3_600_000)).app.backoff).toBe(0);
  expect((await app.readHealth(NOW + 26 * 3_600_000)).app.backoff).toBe(1);
});
