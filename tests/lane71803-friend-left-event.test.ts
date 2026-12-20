// Lane 71803, finding 71802-1 (the interim half, pending Rem): a deletion drops the `requests` row, the only record
// of the friend's e-mail, while Spotify's allowlist keeps the address, and nothing told Rem a friend had left. Step 1
// now records one `friend-left` event, which the hourly health check reports as `event`.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { execDeletionStatements, getAppMeta, readHealth } from "@/lib/app-db";
import { runDeletion, type DeletionDeps } from "@/lib/deletion";
import { healthVerdict } from "@/lib/health";
import { freshAppDb, seedUser } from "./isolation/harness";

const T0 = 1_800_000_000_000;
const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
let db: ReturnType<typeof freshAppDb>;
let clock = T0;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
const events = async () => (await q("SELECT uid, code, at FROM events ORDER BY id")).map((r) => ({ ...r }));

let destroyed: string[] = [];
function deps(): DeletionDeps {
  return {
    exec: execDeletionStatements,
    databases: async () => [`lb-u-${B}`].filter((n) => !destroyed.includes(n)),
    ownerOf: async (name) => (name === `lb-u-${B}` && !destroyed.includes(name) ? B : null),
    destroy: async (name) => {
      destroyed.push(name);
    },
    telemetry: { deleteUser: async () => {}, appendLifecycle: async () => {} },
    now: () => clock,
    by: "test",
  };
}

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  vi.spyOn(console, "error").mockImplementation(() => {});
  clock = T0;
  destroyed = [];
  await seedUser(db.raw(), { uid: A, status: "active", admin: true });
  await seedUser(db.raw(), { uid: B, status: "active", statusAt: T0 - 1000 });
});
afterEach(() => {
  db.close();
  vi.restoreAllMocks();
});

it("a friend's deletion records one friend-left event, across its retries, and the health check reports it", async () => {
  expect(await runDeletion(B, deps())).toEqual({ kind: "pending", step: "window" });
  clock = T0 + 10_000;
  expect(await runDeletion(B, deps())).toEqual({ kind: "pending", step: "window" });
  clock = T0 + 120_000;
  expect(await runDeletion(B, deps())).toEqual({ kind: "done" });
  expect(await events()).toEqual([{ uid: B, code: "friend-left", at: T0 }]);

  const h = await readHealth(T0 + 120_000);
  expect(h.app.events).toEqual({ "friend-left": 1 });
  const v = healthVerdict({ isolationEvents: 0, ownerCapture: null, dailyAgeMs: null, quotaAhead: null, budgetMode: null, meterAgeMs: null, app: h.app });
  expect(v.reasons).toEqual(["event"]);
});

it("a refused deletion records no friend-left event", async () => {
  expect(await runDeletion(B, deps(), "revoked")).toEqual({ kind: "refused", reason: "status" });
  expect(await runDeletion(A, deps())).toEqual({ kind: "refused", reason: "admin" });
  expect(await events()).toEqual([]);
});
