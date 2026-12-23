// Lane 71758, lane 71727's table row 2 (Rem, 4:55 AM): the tick lease (lane 71797) writes one `lease` event per
// active user an hour, `alarmed = 1` and naming a uid that still has a users row, so neither the health check nor
// the orphan-events sweep (lane 71755 F2) ever removed one, and /privacy's five days could not hold for them. The
// daily sweeps now delete `lease` and `lease-store` events over 30 days old; every other event is untouched.
import { afterEach, beforeEach, expect, it } from "vitest";
import { dailySweeps, getAppMeta, recordLeases } from "@/lib/app-db";
import { DELETED_ROW_SWEEP_MS } from "@/lib/deletion";
import { freshAppDb, seedUser } from "./isolation/harness";

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;
const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
let db: ReturnType<typeof freshAppDb>;
const events = async () =>
  (await db.raw().execute("SELECT uid, code, at FROM events ORDER BY at, code")).rows.map((r) => [r.uid, r.code, (NOW - Number(r.at)) / DAY]);

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  await seedUser(db.raw(), { uid: A, status: "active", admin: true });
  await seedUser(db.raw(), { uid: B, status: "active" });
});
afterEach(() => db.close());

it("lease rows over 30 days old go, younger ones and every other event stay", async () => {
  await recordLeases(NOW - 31 * DAY, [A, B], true);
  await recordLeases(NOW - 29 * DAY, [B], true);
  await db.raw().execute({ sql: "INSERT INTO events (at, uid, code, alarmed) VALUES (?, ?, 'invalid-grant', 1)", args: [NOW - 40 * DAY, B] });
  const out = await dailySweeps(NOW, DELETED_ROW_SWEEP_MS);
  expect(out.leaseEvents).toBe(3);
  expect(await events()).toEqual([
    [B, "invalid-grant", 40],
    [B, "lease", 29],
    [null, "lease-store", 29],
  ]);
});

it("a lease exactly 30 days old stays until the next run", async () => {
  await recordLeases(NOW - 30 * DAY + 1, [B], false);
  expect((await dailySweeps(NOW, DELETED_ROW_SWEEP_MS)).leaseEvents).toBe(0);
  expect((await dailySweeps(NOW + DAY, DELETED_ROW_SWEEP_MS)).leaseEvents).toBe(1);
});
