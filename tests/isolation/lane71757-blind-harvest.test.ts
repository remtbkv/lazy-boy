// Lane 71757, lane 71739's finding 3: with the player bucket refused (blind, §7.8) only users the
// probe last saw active in the past 3 hours get the 30-minute rule; the rest wait for the 2-hour
// backstop, and plays past the last 50 in those 2 hours are lost. A blind harvest that lands a play
// shows the person listening, so the step stamps the probe's stoppedAt with that harvest's time and
// the 30-minute rule counts from there. A harvest that lands nothing spends no further call.
// Known answers K1a-b are lane 71739's out/ka.mjs, run here against the repo's policy.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta } from "@/lib/app-db";
import { decideHarvest, type ProbeState } from "@/lib/harvest-policy";
import { mintUid, type Uid } from "@/lib/identity";
import { runTick } from "@/lib/sync/tick";
import { freshAppDb, seedUser } from "./harness";
import { FAR, ZEN, memoryStepStore, stubCronSecrets, tickDeps, tickSpotify, type Script } from "./tick-harness";

const A: Uid = mintUid("aaaaaaaaaaaa");
const B: Uid = mintUid("bbbbbbbbbbbb");
const NOW = Date.UTC(2026, 9, 16, 18, 0);
const MIN = 60_000;
const H = 60 * MIN;

let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
let stores: { [k: string]: ReturnType<typeof memoryStepStore> };

const stoppedLongAgo: ProbeState = { v: 1, track: "a", progressMs: 0, at: NOW - 4 * H, stoppedAt: NOW - 4 * H, changes: 0, tail: false, retryAt: null };
const play = (n: number) => ({ trackId: `${A}-t${n}`, playedAt: new Date(NOW - (10 - n) * MIN).toISOString() });

function install(recentA: Script["recent"]) {
  const spotify = tickSpotify({ [`at-${A}`]: { player: { trackId: "p", isPlaying: true, progressMs: 0 }, recent: recentA }, [`at-${B}`]: {} });
  vi.stubGlobal("fetch", spotify.fetch);
  return spotify;
}
const harvests = (spotify: ReturnType<typeof tickSpotify>) =>
  spotify.calls.filter((c) => c.bearer === `at-${A}` && c.path === "/v1/me/player/recently-played").length;

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  await seedUser(db.raw(), { uid: A, status: "active" });
  await seedUser(db.raw(), { uid: B, status: "active", admin: true });
  for (const u of [A, B]) await q("INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (:u, 'v1.x', 0, 0)", { u });
  await q("INSERT INTO sync_state (uid, state, next_probe_at) VALUES (:u, 'idle', :t)", { u: B, t: FAR * 1000 });
  // The player bucket is cooling down: every step this test runs is blind.
  await q("INSERT INTO app_meta (key, value) VALUES ('cooldown:player', :v)", { v: String(FAR * 1000) });
  stores = { [A]: memoryStepStore(A), [B]: memoryStepStore(B) };
  stores[A].probe = stoppedLongAgo;
  stubCronSecrets();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  db.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("lane 71757 (71739 finding 3): a blind harvest that lands a play turns on the 30-minute rule", () => {
  it("K1a-b: blind, last seen stopped 4 h ago, the policy waits for the 2-hour backstop", () => {
    const blind = (since: number, probe: ProbeState) =>
      decideHarvest({ now: NOW, probe, probeOk: false, lastHarvestAt: NOW - since, brake: "normal", backstopMs: 2 * H, cooldownUntil: 0, openApp: false });
    expect(blind(119 * MIN, stoppedLongAgo)).toBeNull();
    expect(blind(120 * MIN, stoppedLongAgo)).toBe("backstop");
    // …and once a harvest has stamped stoppedAt, 30 minutes on is enough.
    expect(blind(30 * MIN, { ...stoppedLongAgo, stoppedAt: NOW - 30 * MIN })).toBe("backstop");
  });

  it("A, idle 4 h, starts listening during a player ban: the backstop's harvest lands plays, and A is harvested again 31 minutes on", async () => {
    const spotify = install([play(2), play(1)]);
    await runTick(tickDeps({ now: () => NOW, stores }).deps, ZEN);
    expect(harvests(spotify)).toBe(1);
    expect(stores[A].plays.size).toBe(2);
    expect(stores[A].probe).toMatchObject({ stoppedAt: NOW, track: "a" });

    const later = install([play(4), play(3), play(2), play(1)]);
    const r = await runTick(tickDeps({ now: () => NOW + 31 * MIN, stores }).deps, ZEN);
    expect(r.detail!.steps).toEqual([{ uid: A, outcome: "ok", trigger: "backstop", added: 2 }]);
    expect(harvests(later)).toBe(1);
    expect(stores[A].probe).toMatchObject({ stoppedAt: NOW + 31 * MIN });
  });

  it("a blind harvest that lands nothing leaves stoppedAt alone and spends no call 31 minutes on", async () => {
    const spotify = install([]);
    await runTick(tickDeps({ now: () => NOW, stores }).deps, ZEN);
    expect(harvests(spotify)).toBe(1);
    expect(stores[A].probe).toEqual(stoppedLongAgo);
    const r = await runTick(tickDeps({ now: () => NOW + 31 * MIN, stores }).deps, ZEN);
    expect(r.detail!.steps).toEqual([{ uid: A, outcome: "ok" }]);
    expect(harvests(spotify)).toBe(1);
  });

  it("a harvest with the probe working leaves stoppedAt to the probe", async () => {
    await q("DELETE FROM app_meta WHERE key = 'cooldown:player'");
    stores[A].probe = { ...stoppedLongAgo, track: "p" };
    vi.stubGlobal("fetch", tickSpotify({ [`at-${A}`]: { player: null, recent: [play(2), play(1)] }, [`at-${B}`]: {} }).fetch);
    await runTick(tickDeps({ now: () => NOW, stores }).deps, ZEN);
    expect(stores[A].plays.size).toBe(2);
    expect(stores[A].probe).toMatchObject({ stoppedAt: NOW - 4 * H });
  });
});
