// Lane 71763, runbook finding 71763-1 (red on purpose, test only): lane 71718's deploy checklist, step 10, says
// to run verify-derived "after one sync tick (wait two minutes)" and expects every line OK, because "the
// deploy's first recompute repairs" the stored totals R3 left marked (alltime_dirty). On converge/final the
// recompute runs only inside a harvest (db.ts:1295, db.ts:1537), and since lane 71805 a track change with no
// open tab waits for a 20-minute batch after the last harvest (harvest-policy.ts:108, :157). So one tick
// after the deploy, with Rem listening and no tab open, the totals are still the stale ones and verify-derived
// reads alltime_stats FAIL. The rehearsal measured 18 minutes (out/rb-sD1-notab.log); with Home open, the
// tab's load sync harvests at once and the totals are right a minute after the deploy (out/rb-sD1-tab.log).
// The first case states the checklist's claim and fails; the control, the open tab, passes.
// Lane 72738: step 10 now waits for the first harvest (open Home, or 22 minutes with no tab;
// docs/multi-user/DEPLOY_CHECKLIST.md), so the first case states that claim and passes.
import "./lane71762-env";
import { pagePost } from "./page-user";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./lane71762-world")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./lane71762-world")).nextServerMock(await orig()));
vi.mock("next/cache", async () => await import("./stubs/next-cache-faithful"));
vi.setConfig({ testTimeout: 600_000 });

import { Browser, dbQuery, installFetch, REM_UID, run, seedRem, SESSIONS, signIn, spotify } from "./lane71762-world";

const MIN = 60_000;
let T0 = 0;
const rem = new Browser("REM");
const tab = rem.tab("REM-home");

async function tick() {
  const { liveTickDeps } = await import("@/lib/sync/tick-deps");
  const { runTick, PHASE3_TICK } = await import("@/lib/sync/tick");
  const afters: Promise<unknown>[] = [];
  const deps = { ...liveTickDeps(async () => {}), after: (x: Promise<unknown>) => void afters.push(x), budgetMode: async () => "normal" as const, config: { ...PHASE3_TICK, signups: "invite" as const } };
  const r = await runTick(deps, `Bearer ${process.env.CRON_SECRET}`);
  await Promise.allSettled(afters);
  return r.detail?.steps.find((s) => s.uid === REM_UID) ?? null;
}

/** verify-derived's alltime_stats line: the stored totals against a recompute over the plays (its SELECT). */
async function totals() {
  const real = "(context_type IS NULL OR context_type <> 'backfill') AND skipped = 0";
  const [r] = await dbQuery("lazyboy", `SELECT COUNT(CASE WHEN ${real} THEN 1 END) AS plays, COALESCE(SUM(CASE WHEN ${real} THEN listened_ms END), 0) AS durationMs FROM plays`);
  const stored = JSON.parse(String((await dbQuery("lazyboy", "SELECT value FROM meta WHERE key = 'alltime_stats'"))[0].value)) as { plays: number; durationMs: number };
  return { stored: { plays: stored.plays, durationMs: stored.durationMs }, recomputed: { plays: Number(r.plays), durationMs: Number(r.durationMs) } };
}

/** The state R3 and production's ticks leave at the deploy: stored totals two plays short, no throughId (production
 *  writes none), and alltime_dirty set by the fill. Then the clock moves to the deploy, Rem still listening. */
async function deployState() {
  const t = await totals();
  const stale = { ...JSON.parse(String((await dbQuery("lazyboy", "SELECT value FROM meta WHERE key = 'alltime_stats'"))[0].value)), plays: t.recomputed.plays - 2, durationMs: t.recomputed.durationMs - 360_000 };
  delete stale.throughId;
  await dbQuery("lazyboy", "UPDATE meta SET value = ? WHERE key = 'alltime_stats'", [JSON.stringify(stale)]);
  await dbQuery("lazyboy", "INSERT INTO meta (key, value) VALUES ('alltime_dirty', '1') ON CONFLICT(key) DO UPDATE SET value = '1'");
  expect((await totals()).stored).not.toEqual((await totals()).recomputed);
}

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  installFetch();
  if (T0 === 0) {
    await seedRem();
    expect(await signIn(rem, "REM")).not.toMatch(/error=/);
    T0 = Date.now();
    // Rem listens all day, a track ending every 3 minutes, so every probe sees a change.
    SESSIONS.REM = [[0, 24 * 60]];
    spotify.dayStart = T0 - 6 * 60 * MIN;
    vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  }
});

describe("71763-1: runbook step 10, verify-derived one tick after the deploy", () => {
  // Lane 72726 marked this it.fails while the checklist said "after one sync tick". Lane 72738 fixed the step's
  // wording (docs/multi-user/DEPLOY_CHECKLIST.md step 10): with no tab open, wait 22 minutes after the deploy for
  // the 20-minute batch harvest. The case checks that claim, and that one tick alone still leaves the totals stale.
  it("as the checklist says: no tab open, the stored totals equal the recompute 22 minutes after the deploy, not one tick after", async () => {
    vi.setSystemTime(T0);
    await tick(); // the harvest before the deploy (production's last)
    await deployState();
    vi.setSystemTime(T0 + 4 * MIN);
    await tick(); // the deploy's first tick
    const early = await totals();
    expect(early.stored).not.toEqual(early.recomputed);
    for (let m = 6; m <= 22; m += 2) {
      vi.setSystemTime(T0 + m * MIN); // the pingers' ticks, one every two minutes at most
      await tick();
    }
    const t = await totals();
    console.info(`71763-1 after 22 min ${JSON.stringify(t)}`);
    expect(t.stored).toEqual(t.recomputed);
  });

  it("control: with Rem's Home open, the tab's load sync harvests and the totals are right at once", async () => {
    vi.setSystemTime(T0 + 30 * MIN);
    await tick();
    await deployState();
    vi.setSystemTime(T0 + 34 * MIN);
    await tick();
    tab.extra.set("x-sync", "load");
    const o = await run(tab, async () => (await import("@/app/api/sync/route")).POST(pagePost()));
    tab.extra.delete("x-sync");
    expect(o.kind === "response" && /"trigger":"(change|open-app)"/.test(o.text)).toBe(true);
    const t = await totals();
    expect(t.stored).toEqual(t.recomputed);
  });

  it("nothing played since the last harvest: opening Home leaves the totals stale, the 2-hour backstop repairs them", async () => {
    SESSIONS.REM = [[0, 6 * 60 + 40]]; // the music stops at T0 + 40 min
    for (let m = 36; m <= 60; m += 2) {
      vi.setSystemTime(T0 + m * MIN); // the tail harvest and its one retry pass before the deploy
      await tick();
    }
    await deployState();
    vi.setSystemTime(T0 + 64 * MIN);
    await tick();
    tab.extra.set("x-sync", "load");
    await run(tab, async () => (await import("@/app/api/sync/route")).POST(pagePost()));
    tab.extra.delete("x-sync");
    const early = await totals();
    expect(early.stored).not.toEqual(early.recomputed);
    for (let m = 66; m <= 184; m += 2) {
      vi.setSystemTime(T0 + m * MIN);
      await tick();
    }
    const t = await totals();
    expect(t.stored).toEqual(t.recomputed);
  });
});
