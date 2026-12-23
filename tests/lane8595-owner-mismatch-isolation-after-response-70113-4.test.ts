// Lane 8595, finding 70113-4 (from lane 70113's store-open test). db.ts's header and the
// getTelemetryClient doc say a user path never awaits the telemetry client, and GOTCHAS "Two
// clients" says never await a telemetry call on a user path. settleOpen awaited the owner-mismatch
// isolation row's write, so a refused open answered only after a slow or frozen telemetry host did.
// The row now rides afterResponse() like every other telemetry write: here after() collects its
// callbacks the way Next holds them until the response is out (tests/telemetry-after.test.ts).
import { copyFileSync } from "node:fs";
import path from "node:path";
import { createClient } from "@libsql/client";
import { beforeAll, describe, expect, it, vi } from "vitest";

// The telemetry client shares the sim file (tests/setup.ts leaves TELEMETRY_DATABASE_URL unset):
// its batches are held for TELEMETRY_DELAY_MS, standing in for a slow or frozen telemetry host.
const TELEMETRY_DELAY_MS = 1_500;
vi.mock("@libsql/client", async (orig) => {
  const real = (await orig()) as typeof import("@libsql/client");
  return {
    ...real,
    createClient: (cfg: Parameters<typeof real.createClient>[0]) => {
      const c = real.createClient(cfg);
      if (cfg.url === process.env.TURSO_DATABASE_URL) {
        const batch = c.batch.bind(c);
        c.batch = (async (stmts: Parameters<typeof c.batch>[0], mode?: Parameters<typeof c.batch>[1]) => {
          await new Promise((r) => setTimeout(r, TELEMETRY_DELAY_MS));
          return batch(stmts, mode);
        }) as typeof c.batch;
      }
      return c;
    },
  };
});

const pending = vi.hoisted(() => ({ tasks: [] as (() => unknown)[] }));
vi.mock("next/server", () => ({ after: (task: () => unknown) => void pending.tasks.push(task) }));

/** The response has gone out: run what after() was handed. */
async function drainAfter() {
  while (pending.tasks.length) await Promise.all(pending.tasks.splice(0).map((t) => t()));
}

import { forUserAt, StoreRefusedError } from "@/lib/db";
import { A, B, dumpDb, seedUser, useUserFiles } from "./isolation/user-dbs";

let dir = "";
beforeAll(async () => {
  dir = useUserFiles();
  await seedUser(forUserAt(A, "src"), "A");
  await drainAfter();
}, 30_000);

const fileOf = (db: string) => path.join(dir, `${db}.db`);

/** B's owner-mismatch rows in client_metrics (0 before the table exists). Since lane 71551 the row
 *  carries no uid, so this counts every owner-mismatch row; B is the only refused opener here. */
async function eventsForB(): Promise<number> {
  const c = createClient({ url: process.env.TURSO_DATABASE_URL as string });
  const r = await c
    .execute({
      sql: "SELECT count(*) AS n FROM client_metrics WHERE event = 'isolation' AND meta = ? AND user_id IS NULL",
      args: ["owner-mismatch"],
    })
    .catch(() => ({ rows: [{ n: 0 }] }));
  c.close();
  return Number(r.rows[0].n);
}

describe("70113-4: a refused open does not wait on the telemetry store", () => {
  it("B's refusal at A's database answers before the isolation row is written", async () => {
    copyFileSync(fileOf("src"), fileOf("t4"));
    const before = await eventsForB();
    const t0 = performance.now();
    await expect(forUserAt(B, "t4").searchHistory("")).rejects.toBeInstanceOf(StoreRefusedError);
    const ms = Math.round(performance.now() - t0);
    const written = (await eventsForB()) - before;
    console.log(`70113-4 refusal took ${ms} ms with telemetry writes held ${TELEMETRY_DELAY_MS} ms, rows written before the response: ${written}`);
    expect(written).toBe(0);
    expect(ms).toBeLessThan(TELEMETRY_DELAY_MS / 2);
    await drainAfter();
  });

  it("control: the isolation row lands once the after() queue drains, and A's database is untouched", async () => {
    copyFileSync(fileOf("src"), fileOf("t4c"));
    const before = await eventsForB();
    await expect(forUserAt(B, "t4c").setUserTzOffset(60)).rejects.toMatchObject({ code: "owner-mismatch" });
    await drainAfter();
    expect((await eventsForB()) - before).toBe(1);
    expect(await dumpDb("t4c")).toBe(await dumpDb("src"));
  });
});
