// Lane 71611, finding 71084-2 (decided by lane 71590, DECIDED.md Q60 option b: read with a margin
// and count by row identity). An isolation event's ts is stamped before its insert commits
// (db.ts recordClientMetrics: `const now = Date.now();` then `await client.batch(`), on each
// instance's own clock, so an event can commit after a newer one was reported with a ts behind
// the health check's mark. The route reads a margin behind the mark and counts by row id:
//   M1  the shrunk case of lane 71084 (seed 71084 run 1 event 13): event A reported, event B
//       stamped 1 ms before A and committed after; the next check is red, the one after green;
//   M2  the same events read twice through the margin: the second check stays green;
//   M3  a mark written before the row id was kept (a bare ts) is read strictly after its ts, as
//       before, so the event it names is not reported again.
// The real store (the throwaway file) holds every input. Committing later is inserting later:
// client_metrics.id is AUTOINCREMENT, so a later insert has the higher id.
import { beforeEach, describe, expect, it } from "vitest";
import { GET } from "@/app/api/cron/health/route";
import { meterFlush, setBudgetMode } from "@/lib/db";
import { reportIsolation } from "@/lib/isolation";
import { rawClient, resetStore } from "./adversarial/helpers";
import { ownerStore } from "./owner-store";
import { FAR } from "./isolation/harness";

const H = 3_600_000;
const call = () => GET(new Request("http://x/api/cron/health", { headers: { authorization: "Bearer ext-secret" } }));
const answer = async () => {
  const res = await call();
  return { status: res.status, body: await res.json() };
};
const RED = { status: 500, body: { ok: false, reasons: ["isolation"], unchecked: [] } };
const GREEN = { status: 200, body: { ok: true, reasons: [], unchecked: [] } };

// Every input measurable and healthy (tests/lane71245-health-isolation-window.test.ts).
async function healthy(): Promise<void> {
  await ownerStore().setSpotifyTokens({ accessToken: "a", refreshToken: "r", expiresAt: FAR });
  const c = await rawClient();
  await c.execute({ sql: "INSERT OR REPLACE INTO meta (key, value) VALUES ('last_sync', ?)", args: [new Date().toISOString()] });
  await ownerStore().setHealthMark("daily_at", String(Date.now() - H));
  await ownerStore().setHealthMark("quota_pace", JSON.stringify({ at: Date.now() - H, ahead: false }));
  await setBudgetMode("normal");
  await meterFlush([{ day: new Date().toISOString().slice(0, 10), route: "/api/cron/sync", uid: "-", invocations: 1, cpuUs: 1, wallMs: 1, bytes: 0 }]);
}

// One isolation event committed now, stamped `ts` (the newest row is restamped).
async function eventAt(ts: string): Promise<void> {
  await reportIsolation("cache-stamp");
  const c = await rawClient();
  await c.execute({
    sql: "UPDATE client_metrics SET ts = ? WHERE id = (SELECT MAX(id) FROM client_metrics WHERE event = 'isolation')",
    args: [ts],
  });
}

describe("/api/cron/health, isolation events committed out of order (lane 71611, 71084-2)", () => {
  beforeEach(async () => {
    process.env.CRON_SECRET = "zen-secret";
    process.env.CRON_SECRET_EXT = "ext-secret";
    await resetStore();
    await healthy();
  }, 60_000);

  it("M1: an event stamped 1 ms before a reported one and committed after it turns the next check red once", async () => {
    const a = Date.now() - 60_000;
    await eventAt(new Date(a).toISOString());
    expect(await answer()).toEqual(RED); // reports A
    await eventAt(new Date(a - 1).toISOString()); // B: stamped before A, committed after the check
    expect(await answer()).toEqual(RED);
    expect(await answer()).toEqual(GREEN); // B reported once
  });

  it("M2: events already reported, read again through the margin, keep the next check green", async () => {
    const a = Date.now() - 60_000;
    await eventAt(new Date(a).toISOString());
    await eventAt(new Date(a - 1).toISOString());
    expect(await answer()).toEqual(RED); // reports both
    expect(await answer()).toEqual(GREEN);
    expect(await answer()).toEqual(GREEN);
  });

  it("M3: a mark that is a bare ts (written before row ids) does not report the event it names again", async () => {
    const a = new Date(Date.now() - 60_000).toISOString();
    await eventAt(a);
    await ownerStore().setHealthMark("isolation_seen", a);
    expect(await answer()).toEqual(GREEN);
  });
});
