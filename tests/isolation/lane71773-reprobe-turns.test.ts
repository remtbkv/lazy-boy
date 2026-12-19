// Lane 71773, lane 71739's finding 7: every step in a tick reads the claim's one snapshot of the
// cooldowns and they run together, and client.ts's in-process ban map stops only the sends that
// start after the first 429 has come back. So when a bucket's stored cooldown lapsed with the ban
// still on (the client caps it at 30 minutes), each claimed step sent one call and drew one
// refusal. Now, for 30 minutes after a lapse, the first step to reach the bucket sends alone and
// the rest wait for its answer: a 429 leaves them off the bucket for the tick, as the next tick's
// view would; any other answer lets them call. Its own file because client.ts keeps its bans in
// module state; each case runs at its own wall-clock hour so one case's ban cannot reach the next.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta } from "@/lib/app-db";
import { mintUid, type Uid } from "@/lib/identity";
import { runTick } from "@/lib/sync/tick";
import { freshAppDb, seedUser } from "./harness";
import { ZEN, memoryStepStore, stubCronSecrets, tickDeps, tickSpotify, type Script } from "./tick-harness";

const A: Uid = mintUid("aaaaaaaaaaaa");
const B: Uid = mintUid("bbbbbbbbbbbb");
const C: Uid = mintUid("cccccccccccc");
const USERS = [A, B, C];
const MIN = 60_000;
// 18:00 UTC, far from the 14:51 reset, so a quota cooldown is the 30-minute cap.
const BASE = Date.UTC(2026, 9, 16, 18, 0);
const QUOTA = '{"error":{"status":429,"message":"Too many requests","reason":"QUOTA_EXCEEDED"}}';
const PLAYER = "/v1/me/player";
const RECENT = "/v1/me/player/recently-played";

let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
let stores: { [k: string]: ReturnType<typeof memoryStepStore> };

const healthy = (uid: string): Script => ({
  player: { trackId: `${uid}-now`, isPlaying: true, progressMs: 5_000 },
  recent: [{ trackId: `${uid}-t1`, playedAt: "2026-10-16T17:55:00.000Z" }],
});

/** Spotify for the three users, healthy unless `quota` names a bucket refused with
 *  QUOTA_EXCEEDED. A send is answered once all three users' sends to its path have arrived, or 2 s
 *  after it arrived: three steps that call together all send before any answer, however loaded
 *  the machine, and one sending alone is answered after the 2 s. `log` keeps the order of sends
 *  and answers. */
function install(quota: string | null) {
  const inner = tickSpotify(Object.fromEntries(USERS.map((u) => [`at-${u}`, healthy(u)]))).fetch.getMockImplementation()!;
  const log: string[] = [];
  const arrived = new Map<string, number>();
  const held = new Map<string, (() => void)[]>();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).pathname;
      log.push(`send ${path}`);
      const n = (arrived.get(path) ?? 0) + 1;
      arrived.set(path, n);
      if (n >= USERS.length) for (const go of held.get(path)?.splice(0) ?? []) go();
      else
        await new Promise<void>((r) => {
          held.set(path, [...(held.get(path) ?? []), r]);
          setTimeout(r, 2_000);
        });
      log.push(`answer ${path}`);
      if (path === quota) return new Response(QUOTA, { status: 429, headers: { "Retry-After": "3600" } });
      return inner(input, init);
    }),
  );
  return { sends: (path: string) => log.filter((e) => e === `send ${path}`).length, log: (path: string) => log.filter((e) => e.endsWith(` ${path}`)) };
}

/** Run one tick at `t`, wall clock held there too (client.ts stamps its bans from it). */
async function tickAt(t: number) {
  vi.setSystemTime(t);
  const r = await runTick(tickDeps({ now: () => t, stores }).deps, ZEN);
  return r.detail!.steps.map((s) => s.outcome).sort();
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  db = freshAppDb();
  await getAppMeta("schema_version");
  for (const u of USERS) {
    await seedUser(db.raw(), { uid: u, status: "active", admin: u === B });
    await q("INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (:u, 'v1.x', 0, 0)", { u });
  }
  stores = Object.fromEntries(USERS.map((u) => [u, memoryStepStore(u)]));
  stubCronSecrets();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  db.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("lane 71773 (71739 finding 7): a lapsed cooldown is re-probed by one step, not every step", () => {
  it("the player bucket lapsed a minute ago and is still refused: one probe is sent, the rest go blind", async () => {
    const T = BASE;
    await q("INSERT INTO app_meta (key, value) VALUES ('cooldown:player', :v)", { v: String(T - MIN) });
    const spotify = install(PLAYER);
    const outcomes = await tickAt(T);
    expect(spotify.sends(PLAYER)).toBe(1);
    // The refused step reports the quota; the two that waited skip the probe, as a cooling bucket
    // does, and still harvest blind.
    expect(outcomes).toEqual(["ok", "ok", "quota"]);
    expect(spotify.sends(RECENT)).toBe(3);
    expect(Number(await getAppMeta("cooldown:player"))).toBeGreaterThanOrEqual(T + 30 * MIN);
  }, 30_000);

  it("the player bucket lapsed a minute ago and answers: the others probe once the first has its answer", async () => {
    const T = BASE + 2 * 3_600_000;
    await q("INSERT INTO app_meta (key, value) VALUES ('cooldown:player', :v)", { v: String(T - MIN) });
    const spotify = install(null);
    expect(await tickAt(T)).toEqual(["ok", "ok", "ok"]);
    expect(spotify.sends(PLAYER)).toBe(3);
    expect(spotify.log(PLAYER).slice(0, 3)).toEqual([`send ${PLAYER}`, `answer ${PLAYER}`, `send ${PLAYER}`]);
  }, 30_000);

  it("the recently-played bucket lapsed a minute ago and is still refused: one harvest call, one count", async () => {
    const T = BASE + 4 * 3_600_000;
    await q("INSERT INTO app_meta (key, value) VALUES ('cooldown:recently-played', :v)", { v: String(T - MIN) });
    const spotify = install(RECENT);
    expect(await tickAt(T)).toEqual(["ok", "ok", "quota"]);
    expect(spotify.sends(PLAYER)).toBe(3);
    expect(spotify.sends(RECENT)).toBe(1);
    // The brake's counter: the steps that waited and skipped counted no call.
    expect(Number((await q("SELECT SUM(rp_calls) AS n FROM sync_state"))[0].n)).toBe(1);
    expect(Number(await getAppMeta("cooldown:recently-played"))).toBeGreaterThanOrEqual(T + 30 * MIN);
  }, 30_000);

  it("a cooldown that lapsed over 30 minutes ago holds nobody: the probes go out together", async () => {
    const T = BASE + 6 * 3_600_000;
    await q("INSERT INTO app_meta (key, value) VALUES ('cooldown:player', :v)", { v: String(T - 31 * MIN) });
    const spotify = install(null);
    expect(await tickAt(T)).toEqual(["ok", "ok", "ok"]);
    expect(spotify.log(PLAYER).slice(0, 3)).toEqual([`send ${PLAYER}`, `send ${PLAYER}`, `send ${PLAYER}`]);
  }, 30_000);
});
