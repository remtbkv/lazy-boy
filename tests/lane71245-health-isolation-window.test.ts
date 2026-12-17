// Lane 71245 (hand mutants over the health check since 9f0505f8): what src/lib/health.ts:6-9 and
// src/app/api/cron/health/route.ts:33-35 promise about the isolation e-mail since 04b4cdc5 and
// 8f62143c, and no test held. Green at HEAD, red on one mutant of route.ts:
//   K1 (M01, ISOLATION_LOOKBACK_MS 48 h -> 72 h): with the mark write failing, an event e-mails on
//      each check "until the mark write succeeds or the event is 48 hours old";
//   K2 (M02, the floor guard on the mark dropped): a mark older than 48 hours does not reach back
//      past the floor ("at most 48 hours back", health.ts:27; route.ts:13 "past saving as news");
//   K3 (M05, the mark written as the check's time instead of events.newest): an event stamped
//      after the newest one reported but committed after the check is still reported
//      (health.ts:27 "newer than the newest one a check reported").
// The real store (the throwaway file) holds every input; only the isolation_seen write is made to
// fail where a row says so.
// Landed by lane 71279 for findings 71245-1 (K1, K2) and 71245-2 (K3).
import { beforeEach, describe, expect, it, vi } from "vitest";

const f = vi.hoisted(() => ({ seenWriteDown: false }));
vi.mock("@/lib/db", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...real,
    forUser: (uid: Parameters<typeof real.forUser>[0]) => {
      const store = real.forUser(uid);
      return {
        ...store,
        setHealthMark: (key: string, value: string) =>
          f.seenWriteDown && key === "isolation_seen"
            ? Promise.reject(new Error("core store unreachable"))
            : store.setHealthMark(key as Parameters<typeof store.setHealthMark>[0], value),
      };
    },
  };
});

import { GET } from "@/app/api/cron/health/route";
import { meterFlush, setBudgetMode } from "@/lib/db";
import { reportIsolation } from "@/lib/isolation";
import { rawClient, resetStore } from "./adversarial/helpers";
import { ownerStore, ownerUid } from "./owner-store";
import { FAR } from "./isolation/harness";

const H = 3_600_000;
const call = () => GET(new Request("http://x/api/cron/health", { headers: { authorization: "Bearer ext-secret" } }));
const answer = async () => {
  const res = await call();
  return { status: res.status, body: await res.json() };
};
const RED = { status: 500, body: { ok: false, reasons: ["isolation"], unchecked: [] } };
const GREEN = { status: 200, body: { ok: true, reasons: [], unchecked: [] } };

// Every input measurable and healthy (tests/isolation/health.test.ts `healthy()`).
async function healthy(): Promise<void> {
  await ownerStore().setSpotifyTokens({ accessToken: "a", refreshToken: "r", expiresAt: FAR });
  const c = await rawClient();
  await c.execute({ sql: "INSERT OR REPLACE INTO meta (key, value) VALUES ('last_sync', ?)", args: [new Date().toISOString()] });
  await ownerStore().setHealthMark("daily_at", String(Date.now() - H));
  await ownerStore().setHealthMark("quota_pace", JSON.stringify({ at: Date.now() - H, ahead: false }));
  await setBudgetMode("normal");
  await meterFlush([{ day: new Date().toISOString().slice(0, 10), route: "/api/cron/sync", uid: "-", invocations: 1, cpuUs: 1, wallMs: 1, bytes: 0 }]);
}

// One isolation event at `ts` (only rows newer than `after` are restamped).
async function eventAt(ts: string, after = ""): Promise<void> {
  await reportIsolation("cache-stamp", ownerUid());
  const c = await rawClient();
  await c.execute({
    sql: "UPDATE client_metrics SET ts = ? WHERE event = 'isolation' AND ts > ? AND ts > ?",
    args: [ts, after, new Date(Date.now() - 60_000).toISOString()],
  });
}
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

describe("/api/cron/health, the isolation e-mail's repeats and its window (lane 71245)", () => {
  beforeEach(async () => {
    process.env.CRON_SECRET = "zen-secret";
    process.env.CRON_SECRET_EXT = "ext-secret";
    f.seenWriteDown = false;
    await resetStore();
    await healthy();
  }, 60_000);

  it("K1: with the mark write failing, an event e-mails on each check until it is 48 hours old", async () => {
    await eventAt(ago(47 * H));
    f.seenWriteDown = true;
    expect(await answer()).toEqual(RED);
    expect(await answer()).toEqual(RED); // the repeat: the mark did not move
    const c = await rawClient();
    await c.execute({ sql: "UPDATE client_metrics SET ts = ? WHERE event = 'isolation'", args: [ago(49 * H)] });
    expect(await answer()).toEqual(GREEN); // 48 hours old: the repeats end
  });

  it("K2: a mark older than 48 hours does not count an event older than 48 hours", async () => {
    await ownerStore().setHealthMark("isolation_seen", ago(60 * H));
    await eventAt(ago(50 * H));
    expect(await answer()).toEqual(GREEN);
  });

  it("K3: an event stamped after the newest reported one but committed after the check is reported next check", async () => {
    const start = Date.now();
    const a = new Date(start - 60_000).toISOString();
    await eventAt(a);
    expect(await answer()).toEqual(RED); // reports A; the mark is A's ts
    // B was stamped (on its instance's clock) after A and before that check, and commits now.
    await eventAt(new Date(start - 30_000).toISOString(), a);
    expect(await answer()).toEqual(RED);
    expect(await answer()).toEqual(GREEN); // control: B reported once
  });
});
