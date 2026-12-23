// Lane 71767, finding 71738 row 5 (For Rem 3): in the budget's economy and freeze a harvest that
// lands plays no longer rebuilds Home's payload. It writes a stale mark (one meta row), and Home's
// load rebuilds the payload before it paints (db.ts getCurrentHomePayload), so the rebuild's reads
// run once per visit after listening instead of once per harvest. Normal mode rebuilds per harvest
// as before. A rebuild is counted as the statement that stores `home_payload` (db.ts setMeta), seen
// on the app's own client.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Sent = { sql: string; args: unknown };
const sent: Sent[] = [];
// Run once, just before the next `home_payload` write goes out: a harvest marking the payload
// stale while a load's rebuild is in flight.
let beforePayloadWrite: (() => Promise<void>) | null = null;
vi.mock("@libsql/client", async (orig) => {
  const real = (await orig()) as typeof import("@libsql/client");
  const parts = (s: unknown, a: unknown): Sent =>
    typeof s === "string" ? { sql: s, args: a } : { sql: (s as { sql: string }).sql, args: (s as { args?: unknown }).args };
  return {
    ...real,
    createClient: (cfg: Parameters<typeof real.createClient>[0]) => {
      const c = real.createClient(cfg);
      const execute = c.execute.bind(c);
      c.execute = (async (s: Parameters<typeof execute>[0], a?: unknown) => {
        const p = parts(s, a);
        if (isPayloadWrite(p) && beforePayloadWrite) {
          const run = beforePayloadWrite;
          beforePayloadWrite = null;
          await run();
        }
        sent.push(p);
        return a === undefined ? execute(s) : (execute as (x: unknown, y: unknown) => ReturnType<typeof execute>)(s, a);
      }) as typeof c.execute;
      return c;
    },
  };
});

function isPayloadWrite(p: Sent): boolean {
  return /^\s*INSERT INTO meta/.test(p.sql) && Array.isArray(p.args) && p.args[0] === "home_payload";
}
const rebuilds = () => sent.filter(isPayloadWrite).length;

import { getAppMeta } from "@/lib/app-db";
import { setBudgetMode } from "@/lib/db";
import type { Mode } from "@/lib/budget/modes";
import { recordRecentPlays } from "@/lib/sync/history";
import { rawClient, resetStore } from "./adversarial/helpers";
import { ownerStore } from "./owner-store";

const store = ownerStore();
type FakeSp = Parameters<typeof recordRecentPlays>[0];

const DAY = "2026-12-18";
const item = (id: string, minute: number) => ({
  track: { id, title: `Song ${id}`, artist: "Artist", uri: `spotify:track:${id}`, album: null, albumImage: null, durationMs: 180_000 },
  playedAt: new Date(Date.parse(`${DAY}T12:00:00Z`) + minute * 60_000).toISOString(),
  contextType: null,
  contextUri: null,
});
/** One harvest whose recently-played answer is `ids`, the newest first, four minutes apart: longer
 *  than a song, so the skip rule counts every play and each shows on its day. */
async function harvest(ids: string[]): Promise<number> {
  const recent = ids.map((id, i) => item(id, 4 * (ids.length - i)));
  const sp = { recentlyPlayed: async () => recent, contextName: async () => null } as unknown as FakeSp;
  return recordRecentPlays(sp, store, recent as unknown as Parameters<typeof recordRecentPlays>[2]);
}
async function mark(): Promise<string | null> {
  const c = await rawClient();
  const r = await c.execute("SELECT value FROM meta WHERE key = 'home_payload_stale'");
  return r.rows[0] ? String(r.rows[0].value) : null;
}
const shown = (p: Awaited<ReturnType<typeof store.getHomePayload>>) => (p?.initialTracks ?? []).map((t) => t.id).sort();

const SLOW = 60_000;

beforeEach(async () => {
  await resetStore();
  await getAppMeta("budget_mode"); // the app database's own open makes its schema
  await setBudgetMode("normal");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${DAY}T20:00:00Z`));
  sent.length = 0;
  beforePayloadWrite = null;
}, SLOW);
afterEach(async () => {
  vi.useRealTimers();
  await setBudgetMode("normal");
}, SLOW);

describe("the Home payload in freeze is rebuilt on Home's read", () => {
  it("a landed harvest marks it stale; the next load rebuilds once and clears the mark", async () => {
    expect(await harvest(["s1"])).toBe(1);
    expect(rebuilds()).toBe(1); // normal: the landing rebuilt it
    await setBudgetMode("freeze");

    expect(await harvest(["s2", "s1"])).toBe(1);
    expect(rebuilds()).toBe(1); // freeze: no rebuild on the harvest
    expect(shown(await store.getHomePayload())).toEqual(["s1"]);
    expect(await mark()).not.toBeNull();

    // Home's load: the payload rebuilt before it paints, with the play the harvest landed.
    expect(shown(await store.getCurrentHomePayload())).toEqual(["s1", "s2"]);
    expect(rebuilds()).toBe(2);
    expect(await mark()).toBeNull();
    // A second load, and a harvest that lands nothing: no rebuild, no mark.
    expect(shown(await store.getCurrentHomePayload())).toEqual(["s1", "s2"]);
    expect(await harvest(["s2", "s1"])).toBe(0);
    expect(rebuilds()).toBe(2);
    expect(await mark()).toBeNull();
  }, SLOW);

  it("a harvest that marks during the load's rebuild keeps its mark for the next load", async () => {
    await harvest(["s1"]);
    await setBudgetMode("freeze");
    await harvest(["s2", "s1"]);
    // The load's rebuild has read the plays; before it stores them, s3 lands and marks again.
    beforePayloadWrite = async () => {
      expect(await harvest(["s3", "s2", "s1"])).toBe(1);
    };
    await store.getCurrentHomePayload();
    expect(await mark()).not.toBeNull();
    expect(shown(await store.getCurrentHomePayload())).toEqual(["s1", "s2", "s3"]);
    expect(await mark()).toBeNull();
  }, SLOW);

  it("normal mode rebuilds on every landed harvest and writes no mark", async () => {
    await harvest(["s1"]);
    await harvest(["s2", "s1"]);
    await harvest(["s3", "s2", "s1"]);
    expect(rebuilds()).toBe(3);
    expect(await mark()).toBeNull();
    expect(shown(await store.getCurrentHomePayload())).toEqual(["s1", "s2", "s3"]);
    expect(rebuilds()).toBe(3);
  }, SLOW);

  it("freeze with no stored payload: the landing builds it, as the load's inline path would", async () => {
    await setBudgetMode("freeze");
    expect(await harvest(["s1"])).toBe(1);
    expect(rebuilds()).toBe(1);
    expect(await mark()).toBeNull();
    expect(shown(await store.getCurrentHomePayload())).toEqual(["s1"]);
  }, SLOW);

  // A scripted day on a store with a payload: 12 harvests that each land a play, a Home load after
  // the 4th, the 8th and the 12th, and one more load with nothing new. Normal rebuilds 12 times
  // (each harvest), economy and freeze 3 (each load after listening), so the rebuild's reads fall
  // by the factor of harvests to visits: lane 71738's app-heavy friend, ~150 landed harvests and 8
  // visits a day.
  for (const [mode, want] of [
    ["normal", 12],
    ["economy", 3],
    ["freeze", 3],
  ] as [Mode, number][]) {
    it(`a scripted day in ${mode}: ${want} rebuilds`, async () => {
      const ids = ["p00"];
      await harvest(ids);
      sent.length = 0;
      await setBudgetMode(mode);
      for (let h = 1; h <= 12; h++) {
        ids.unshift(`p${String(h).padStart(2, "0")}`);
        expect(await harvest(ids.slice(0, 50))).toBe(1);
        if (h % 4 === 0) expect(shown(await store.getCurrentHomePayload())).toEqual([...ids].sort());
      }
      await store.getCurrentHomePayload();
      expect(rebuilds()).toBe(want);
    }, SLOW);
  }
});
