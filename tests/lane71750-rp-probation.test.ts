// Lane 71750, 71735 row 2 (finding 3): after a recently-played refusal, every user the ban held
// back used to send at the cooldown's lapse, each into a ban one call can test. Now a tick sends
// one harvest until one lands past the cooldown (Claim.rpProbation), then every pending user again.
// Real app database (the claim, the release), six users, a Spotify scripted per bearer. Each case
// imports a fresh module graph: the Spotify client keeps a long ban in module state, as a
// serverless instance does, and the refusal case would carry it into the next.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mintUid, type Uid } from "@/lib/identity";
import { freshAppDb, seedUser } from "./isolation/harness";
import type { Script } from "./isolation/tick-harness";

type Harness = typeof import("./isolation/tick-harness");
type Tick = typeof import("@/lib/sync/tick");

const USERS: Uid[] = ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc", "dddddddddddd", "eeeeeeeeeeee", "ffffffffffff"].map(mintUid);
const NOW = Date.UTC(2026, 9, 16, 18, 0);
const MIN = 60_000;

let db: ReturnType<typeof freshAppDb>;
let h: Harness;
let tickMod: Tick;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
let stores: Record<string, ReturnType<Harness["memoryStepStore"]>>;

// Paused: a fixed progress on a playing track would read as a repeat at every probe.
const paused = (uid: string, track = `${uid}-now`): Script => ({
  player: { trackId: track, isPlaying: false, progressMs: 5_000 },
  recent: [{ trackId: `${uid}-t1`, playedAt: "2026-10-16T17:55:00.000Z" }],
});

function install(script: (uid: string) => Script = (u) => paused(u)) {
  const spotify = h.tickSpotify(Object.fromEntries(USERS.map((u) => [`at-${u}`, script(u)])));
  vi.stubGlobal("fetch", spotify.fetch);
  return spotify;
}
const harvests = (s: ReturnType<Harness["tickSpotify"]>) => s.calls.filter((c) => c.path === "/v1/me/player/recently-played").length;
const tickAt = (t: number) => tickMod.runTick(h.tickDeps({ now: () => t, stores }).deps, h.ZEN);
const rpCalls = async () => Number((await q("SELECT COALESCE(sum(rp_calls), 0) AS n FROM sync_state"))[0].n);
const setCooldown = (until: number) => q("INSERT INTO app_meta (key, value) VALUES ('cooldown:recently-played', :v)", { v: String(until) });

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

describe("one harvest per tick after a recently-played refusal (71735 row 2)", () => {
  it("six pending users just past the cooldown: the tick sends exactly one recently-played call", async () => {
    await setCooldown(NOW - MIN);
    const spotify = install();
    const r = await tickAt(NOW);
    expect(r.status).toBe(200);
    expect(harvests(spotify)).toBe(1);
    // Every user was still probed; the five held back keep their trigger for a later tick.
    expect(spotify.calls.filter((c) => c.path === "/v1/me/player").length).toBe(6);
    expect((await q("SELECT count(*) AS n FROM sync_state WHERE last_harvest_at IS NOT NULL"))[0].n).toBe(1);
    expect(await rpCalls()).toBe(1);
  });

  it("…and once that harvest has landed past the cooldown, the next tick harvests the other five", async () => {
    await setCooldown(NOW - MIN);
    const spotify = install();
    await tickAt(NOW);
    expect(harvests(spotify)).toBe(1);
    await tickAt(NOW + 2 * MIN);
    expect(harvests(spotify)).toBe(6);
    expect((await q("SELECT count(*) AS n FROM sync_state WHERE last_harvest_at IS NOT NULL"))[0].n).toBe(6);
  });

  it("a refusal on the one harvest keeps the tick after the new cooldown at one send", async () => {
    await setCooldown(NOW - MIN);
    const banned: Script["recent"] = { status: 429, body: JSON.stringify({ error: { status: 429, message: "quota", reason: "QUOTA_EXCEEDED" } }) };
    const spotify = install((u) => ({ ...paused(u), recent: banned }));
    await tickAt(NOW);
    expect(harvests(spotify)).toBe(1);
    expect(await rpCalls()).toBe(1);
    const until = Number((await q("SELECT value FROM app_meta WHERE key = 'cooldown:recently-played'"))[0].value);
    expect(until).toBeGreaterThanOrEqual(NOW + 30 * MIN);
    // A new instance (no in-process ban) past the new cooldown: still one send.
    vi.resetModules();
    h = await import("./isolation/tick-harness");
    tickMod = await import("@/lib/sync/tick");
    const again = install((u) => ({ ...paused(u), recent: banned }));
    await q("UPDATE sync_state SET next_probe_at = :n", { n: until + MIN });
    await tickAt(until + MIN);
    expect(harvests(again)).toBe(1);
    // (rp_calls is not compared here: the client's cooldown is real time, a later quota day.)
  });

  it("no cooldown stored: every pending user harvests in the same tick, as before", async () => {
    const spotify = install();
    await tickAt(NOW);
    expect(harvests(spotify)).toBe(6);
  });

  it("a cooldown with harvests already past it: every pending user harvests", async () => {
    const first = install();
    await tickAt(NOW - 5 * MIN);
    expect(harvests(first)).toBe(6);
    // A cooldown that lapsed before those harvests landed, and a new track for everyone at NOW.
    await setCooldown(NOW - 10 * MIN);
    await q("UPDATE sync_state SET next_probe_at = :n", { n: NOW });
    // Every tab open, so a change harvests at once (lane 71805: with none it waits for the batch).
    await q("UPDATE sync_state SET tab_at = :n", { n: NOW - MIN });
    const next = install((u) => paused(u, `${u}-next`));
    await tickAt(NOW);
    expect(harvests(next)).toBe(6);
  });
});
