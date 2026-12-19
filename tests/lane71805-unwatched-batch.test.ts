// Lane 71805, audit 71804 F1 (the launch blocker): a track change the probe saw is harvested at once
// only while the user's own tab pinged /api/sync in the last 5 minutes; otherwise it waits for a
// 20-minute batch. Rem's month (71804 §1): 147.1 recently-played calls a quota day, three quarters
// of them per-track `change` harvests made while no tab was open; five users like him reach 735.5
// a day, inside the 725-800 where Spotify banned the app in August.
//
// 1. Known answers for decideHarvest with and without a recent tab.
// 2. A day's spend: one listener, 8 hours of 3-minute songs with the app closed.
// 3. No play is lost: 4 hours of 30-second plays (480, nearly ten harvests' worth), the cron's
//    probes late and sometimes missed, a scripted recently-played that answers only the last 50.
// 4. The wiring over the real app database: /api/sync's open-app step stamps sync_state.tab_at,
//    and the tick harvests the watched user's change at once and holds the other's.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PROBE_EVERY_MS,
  UNWATCHED_BATCH_MS,
  WATCHED_MS,
  afterHarvest,
  decideHarvest,
  observe,
  type HarvestInput,
  type HarvestTrigger,
  type ProbeState,
} from "@/lib/harvest-policy";
import { mintUid, type Uid } from "@/lib/identity";
import { freshAppDb, seedUser } from "./isolation/harness";
import type { Script } from "./isolation/tick-harness";

const S = 1_000;
const MIN = 60 * S;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 9, 16, 18, 0);

const changed = (over: Partial<ProbeState> = {}): ProbeState => ({
  v: 1,
  track: "y",
  progressMs: 0,
  at: T0,
  stoppedAt: null,
  changes: 1,
  tail: false,
  retryAt: null,
  ...over,
});
const base = (o: Partial<HarvestInput>): HarvestInput => ({
  now: T0,
  probe: changed(),
  probeOk: true,
  lastHarvestAt: T0 - 5 * MIN,
  brake: "normal",
  backstopMs: 2 * HOUR,
  cooldownUntil: 0,
  openApp: false,
  ...o,
});

describe("a track change waits for the batch unless the tab was seen (71804 F1)", () => {
  it("no tab: a change 5 minutes after the last harvest waits; at 20 minutes it fires", () => {
    expect(decideHarvest(base({}))).toBeNull();
    expect(decideHarvest(base({ tabAt: null }))).toBeNull();
    expect(decideHarvest(base({ lastHarvestAt: T0 - UNWATCHED_BATCH_MS + S }))).toBeNull();
    expect(decideHarvest(base({ lastHarvestAt: T0 - UNWATCHED_BATCH_MS }))).toBe("change");
  });

  it("the tab pinged within 5 minutes: the change fires at once, as decision 28 had it", () => {
    expect(decideHarvest(base({ tabAt: T0 - 2 * MIN }))).toBe("change");
    expect(decideHarvest(base({ tabAt: T0 - WATCHED_MS }))).toBe("change");
    expect(decideHarvest(base({ tabAt: T0 - WATCHED_MS - S }))).toBeNull();
  });

  it("a stop, the backstop and completeness do not wait; the brake's longer batch still holds", () => {
    expect(decideHarvest(base({ probe: changed({ tail: true, stoppedAt: T0 }) }))).toBe("tail");
    expect(decideHarvest(base({ probe: changed({ changes: 25 }) }))).toBe("completeness");
    expect(decideHarvest(base({ lastHarvestAt: T0 - 2 * HOUR, probe: changed({ changes: 0 }) }))).toBe("backstop");
    // share's 15 minutes is shorter than the unwatched batch: the longer one holds.
    expect(decideHarvest(base({ brake: "share", lastHarvestAt: T0 - 16 * MIN }))).toBeNull();
    expect(decideHarvest(base({ brake: "share", lastHarvestAt: T0 - 16 * MIN, tabAt: T0 }))).toBe("change");
    expect(decideHarvest(base({ brake: "all", lastHarvestAt: T0 - 21 * MIN, tabAt: T0 }))).toBeNull();
  });

  it("opening the app still catches up at once", () => {
    expect(decideHarvest(base({ openApp: true }))).toBe("open-app");
  });
});

// ── the simulation: the real observe / decideHarvest / afterHarvest, a scripted Spotify ──────────

type Sim = { harvests: { at: number; trigger: HarvestTrigger }[]; lost: number[]; plays: number };

/** One listener from `start` for `hours`, songs of `songMs`, then stopped for good. The cron
 *  probes every 2 minutes, each tick `lateMs(k)` late (a missed tick is a 2-minute lateness).
 *  A play is listed when it ends; a harvest returns the last 50 listed. `tabAt(t)` is the tab. */
function simulate(o: {
  hours: number;
  songMs: number;
  lateMs: (k: number) => number;
  tabAt?: (t: number) => number | null;
}): Sim {
  const start = T0;
  const end = start + o.hours * HOUR;
  const plays = Math.floor((end - start) / o.songMs);
  const endOf = (i: number) => start + (i + 1) * o.songMs;
  const harvested = new Set<number>();
  const harvests: Sim["harvests"] = [];
  let probe: ProbeState | null = null;
  let lastHarvestAt: number | null = start - 3 * HOUR;
  const stopAt = start + plays * o.songMs;
  for (let k = 0; ; k++) {
    const t = start + k * PROBE_EVERY_MS + o.lateMs(k);
    if (t > stopAt + 4 * HOUR) break;
    const playing = t < stopAt;
    const idx = Math.floor((t - start) / o.songMs);
    const obs = playing ? { trackId: `t${idx}`, isPlaying: true, progressMs: (t - start) % o.songMs } : null;
    probe = observe(probe, obs, t).next;
    const trigger = decideHarvest({
      now: t,
      probe,
      probeOk: true,
      lastHarvestAt,
      brake: "normal",
      backstopMs: 2 * HOUR,
      cooldownUntil: 0,
      openApp: false,
      tabAt: o.tabAt?.(t) ?? null,
    });
    if (!trigger) continue;
    // recently-played: the last 50 plays that ended by now.
    const listed: number[] = [];
    for (let i = 0; i < plays; i++) if (endOf(i) <= t) listed.push(i);
    for (const i of listed.slice(-50)) harvested.add(i);
    harvests.push({ at: t, trigger });
    lastHarvestAt = t;
    probe = afterHarvest(probe, trigger, t);
  }
  const lost: number[] = [];
  for (let i = 0; i < plays; i++) if (!harvested.has(i)) lost.push(i);
  return { harvests, lost, plays };
}

describe("a day's spend with the app closed", () => {
  it("8 hours of 3-minute songs: one harvest per 20 minutes and the tail, where each change was one", () => {
    const r = simulate({ hours: 8, songMs: 3 * MIN, lateMs: () => 0 });
    expect(r.lost).toEqual([]);
    // 8 h / 20 min = 24 batches, plus the first change after the break and the session's tail and
    // its retry. Each probe that saw a new song harvested before: about 160.
    expect(r.harvests.length).toBeLessThanOrEqual(28);
    expect(r.harvests.filter((h) => h.trigger === "change").length).toBeLessThanOrEqual(25);
  });

  it("…and with the tab open the whole time, each change harvests as before", () => {
    const r = simulate({ hours: 1, songMs: 3 * MIN, lateMs: () => 0, tabAt: (t) => t - MIN });
    expect(r.lost).toEqual([]);
    expect(r.harvests.filter((h) => h.trigger === "change").length).toBeGreaterThanOrEqual(19);
  });
});

describe("no play is lost when more plays happen than one harvest returns", () => {
  it("4 hours of 30-second plays (480): every play is in some harvest", () => {
    const r = simulate({ hours: 4, songMs: 30 * S, lateMs: () => 0 });
    expect(r.plays).toBe(480);
    expect(r.lost).toEqual([]);
    // Each harvest covered at most 50 plays' worth of time: no gap between two harvests while
    // playing is longer than 50 plays.
    const playingGaps = r.harvests.slice(1).map((h, i) => h.at - r.harvests[i].at).filter((_, i) => r.harvests[i].at < T0 + 4 * HOUR);
    expect(Math.max(...playingGaps)).toBeLessThan(50 * 30 * S);
  });

  it("…with every tick up to 30 s late and every fifth tick missed", () => {
    const r = simulate({
      hours: 4,
      songMs: 30 * S,
      lateMs: (k) => (k % 5 === 4 ? PROBE_EVERY_MS : (k * 7_919) % (30 * S)),
    });
    expect(r.lost).toEqual([]);
  });

  it("…and the cap that guarantees it: the batch plus one late probe holds fewer than 50 plays of 30 s", () => {
    expect((UNWATCHED_BATCH_MS + PROBE_EVERY_MS) / (30 * S)).toBeLessThan(50);
  });
});

// ── the wiring over the real app database ───────────────────────────────────────────────────────

type Harness = typeof import("./isolation/tick-harness");
type Tick = typeof import("@/lib/sync/tick");
const WATCHED: Uid = mintUid("aaaaaaaaaaaa");
const AWAY: Uid = mintUid("bbbbbbbbbbbb");
const USERS = [WATCHED, AWAY];

describe("the tab's stamp reaches the tick", () => {
  let db: ReturnType<typeof freshAppDb>;
  let h: Harness;
  let tickMod: Tick;
  let stores: Record<string, ReturnType<Harness["memoryStepStore"]>>;
  const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
  const paused = (uid: string, track: string): Script => ({
    player: { trackId: track, isPlaying: false, progressMs: 5_000 },
    recent: [{ trackId: `${uid}-t1`, playedAt: "2026-10-16T17:55:00.000Z" }],
  });
  const install = (track: (uid: string) => string) => {
    const spotify = h.tickSpotify(Object.fromEntries(USERS.map((u) => [`at-${u}`, paused(u, track(u))])));
    vi.stubGlobal("fetch", spotify.fetch);
    return spotify;
  };
  const harvestsOf = (s: ReturnType<Harness["tickSpotify"]>, uid: string) =>
    s.calls.filter((c) => c.path === "/v1/me/player/recently-played" && c.bearer === `at-${uid}`).length;

  beforeEach(async () => {
    vi.resetModules();
    h = await import("./isolation/tick-harness");
    tickMod = await import("@/lib/sync/tick");
    db = freshAppDb();
    await (await import("@/lib/app-db")).getAppMeta("schema_version");
    for (const [i, u] of USERS.entries()) {
      await seedUser(db.raw(), { uid: u, status: "active", admin: i === 0 });
      await q("INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (:u, 'v1.x', 0, 0)", { u });
    }
    stores = Object.fromEntries(USERS.map((u) => [u, h.memoryStepStore(u)]));
    h.stubCronSecrets();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => {
    db.close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("the open tab's timer stamps tab_at even when the cron is running, at most once a minute", async () => {
    install((u) => `${u}-now`);
    const deps = (t: number) => h.tickDeps({ now: () => t, stores }).deps;
    await tickMod.runTick(deps(T0 - 5 * MIN), h.ZEN);
    const r = await tickMod.runOpenApp(deps(T0 - 3 * MIN), { uid: WATCHED, load: false });
    expect(r).toMatchObject({ ran: false, reason: "cron" });
    const tabAt = async () => (await q("SELECT uid, tab_at FROM sync_state ORDER BY uid")).map((x) => x.tab_at);
    expect(await tabAt()).toEqual([T0 - 3 * MIN, null]);
    await tickMod.runOpenApp(deps(T0 - 3 * MIN + 30 * S), { uid: WATCHED, load: false });
    expect(await tabAt()).toEqual([T0 - 3 * MIN, null]);
    await tickMod.runOpenApp(deps(T0 - MIN), { uid: WATCHED, load: false });
    expect(await tabAt()).toEqual([T0 - MIN, null]);
  });

  it("a new track for both, 5 minutes after their last harvest: the watched user harvests now, the other waits for 20 minutes", async () => {
    const first = install((u) => `${u}-now`);
    const deps = (t: number) => h.tickDeps({ now: () => t, stores }).deps;
    await tickMod.runTick(deps(T0 - 5 * MIN), h.ZEN);
    expect(harvestsOf(first, WATCHED) + harvestsOf(first, AWAY)).toBe(2); // the first step's backstop
    await tickMod.runOpenApp(deps(T0 - 2 * MIN), { uid: WATCHED, load: false });
    const next = install((u) => `${u}-next`);
    await q("UPDATE sync_state SET next_probe_at = :n", { n: T0 });
    await tickMod.runTick(deps(T0), h.ZEN);
    expect(harvestsOf(next, WATCHED)).toBe(1);
    expect(harvestsOf(next, AWAY)).toBe(0);
    // The away user's change stays pending and goes with the batch.
    await q("UPDATE sync_state SET next_probe_at = :n", { n: T0 + 15 * MIN });
    await tickMod.runTick(deps(T0 + 15 * MIN), h.ZEN);
    expect(harvestsOf(next, AWAY)).toBe(1);
  });
});
