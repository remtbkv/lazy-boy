// Lane 71750, 71735 row 8 (findings 4-5, For Rem 4): nothing measured the player bucket, whose limit
// is unknown and which the app gates each friend on (PLAN §13.1). The daily chores now read
// yesterday's api_log into the day's player calls and busiest 30 s, and a day past the most the app
// had run without a 429 turns the hourly health check red once. Known answers for the pure parts,
// then the chore and the route against the simulated stores (api_log in the owner's database, as
// with no TELEMETRY_DATABASE_URL).
import { createClient } from "@libsql/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/cron/health/route";
import { appDatabaseUrl, getAppMeta, setAppMeta } from "@/lib/app-db";
import { recordPlayerDay } from "@/lib/daily-chores";
import { meterFlush } from "@/lib/db";
import { isPlayerPath, judgeDay, PLAYER_DAY_BAR_SEED, summarizeDay } from "@/lib/player-day";
import { rawClient, resetStore } from "../adversarial/helpers";
import { ownerStore, ownerUid } from "../owner-store";

const DAY = Date.UTC(2026, 11, 18); // the day read
const NOW = DAY + 24 * 3_600_000 + 9 * 3_600_000; // the chores' 09:00 UTC run the next day

describe("the pure reading", () => {
  it("player paths: /me/player and its commands, relative or /v1, never recently-played", () => {
    expect(["/me/player", "/v1/me/player", "/me/player/next", "/v1/me/player/currently-playing"].map(isPlayerPath)).toEqual([true, true, true, true]);
    expect(["/me/player/recently-played", "/v1/me/player/recently-played", "/me", "/me/playlists", "/v1/me/tracks"].map(isPlayerPath)).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  it("a known day: 1,400 player calls a minute apart and a burst of 70 library calls in 20 s", () => {
    const rows = [
      ...Array.from({ length: 1400 }, (_, i) => ({ ts: DAY + i * 60_000, path: "/me/player", status: 200 })),
      ...Array.from({ length: 70 }, (_, i) => ({ ts: DAY + 3_600_000 + 5_000 + i * 285, path: "/playlists/p/items", status: 200 })),
      { ts: DAY + 7_200_000 + 1, path: "/me/player/recently-played", status: 200 },
    ];
    // The burst sits inside [1 h, 1 h + 30 s) with the player call at 1 h (minute 60): 70 + 1.
    expect(summarizeDay("2026-12-18", rows)).toEqual({ day: "2026-12-18", calls: 1471, playerCalls: 1400, player429: 0, busiest30s: 71 });
  });

  it("over the bar only past it; a clean day raises the bar, a day with a player 429 does not", () => {
    const d = (playerCalls: number, player429 = 0) => ({ day: "d", calls: playerCalls, playerCalls, player429, busiest30s: 1 });
    expect(judgeDay(d(1336), PLAYER_DAY_BAR_SEED)).toEqual({ over: false, nextBar: 1336 });
    expect(judgeDay(d(1337), PLAYER_DAY_BAR_SEED)).toEqual({ over: true, nextBar: 1337 });
    expect(judgeDay(d(2000, 3), PLAYER_DAY_BAR_SEED)).toEqual({ over: true, nextBar: 1336 });
    expect(judgeDay(d(900, 1), 1500)).toEqual({ over: false, nextBar: 1500 });
  });
});

describe("the chore and the health check", () => {
  const call = () => GET(new Request("http://x/api/cron/health", { headers: { authorization: "Bearer zen-secret" } }));

  async function healthyOwner(now: number) {
    const app = createClient({ url: appDatabaseUrl(), intMode: "number" });
    try {
      for (const t of ["user_tokens", "sync_state", "users", "events"]) await app.execute(`DELETE FROM ${t}`);
      await app.execute("DELETE FROM app_meta WHERE key IN ('player_day', 'player_day_bar')");
      await app.execute({
        sql: `INSERT INTO users (uid, account_id, spotify_id, db_name, status, status_at, is_admin, session_epoch, invited_at)
              VALUES (?, 'acct', 'sp', 'lazyboy', 'active', 0, 1, 0, 0)`,
        args: [ownerUid()],
      });
      await app.execute({ sql: "INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (?, 'v1.x', 0, 0)", args: [ownerUid()] });
      await app.execute({ sql: "INSERT INTO sync_state (uid, state, next_probe_at, last_ok_at) VALUES (?, 'idle', 0, ?)", args: [ownerUid(), now - 60_000] });
    } finally {
      app.close();
    }
    await setAppMeta("daily_at", String(now - 3_600_000));
    await ownerStore().setHealthMark("quota_pace", JSON.stringify({ at: now - 3_600_000, ahead: false }));
    await meterFlush([{ day: new Date(now).toISOString().slice(0, 10), route: "/api/x", uid: "-", invocations: 1, cpuUs: 1, wallMs: 1, bytes: 0 }]);
  }

  /** `n` player calls on the day read, a minute apart; `dup` of them logged twice (an exact re-send). */
  async function logDay(n: number, o: { status429?: number; dup?: number } = {}) {
    const c = await rawClient();
    await c.execute("DELETE FROM api_log");
    const stmts = [];
    for (let i = 0; i < n; i++) {
      const status = i < (o.status429 ?? 0) ? 429 : 200;
      const args = [DAY + i * 60_000, "GET", i % 2 ? "/me/player" : "/v1/me/player", status, null, "cron-probe", "u1", null];
      stmts.push({ sql: "INSERT INTO api_log (ts, method, path, status, retry_after, source, user_id, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", args });
      if (i < (o.dup ?? 0)) stmts.push({ sql: stmts[stmts.length - 1].sql, args });
    }
    await c.batch(stmts, "write");
  }

  beforeEach(async () => {
    process.env.CRON_SECRET = "zen-secret";
    await resetStore();
    await getAppMeta("schema_version");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    await healthyOwner(NOW);
    return () => vi.useRealTimers();
  });

  it("a known day over the bar turns the check red once", async () => {
    await logDay(1400, { dup: 50 });
    expect((await call()).status).toBe(200);
    expect(await recordPlayerDay(NOW)).toBe("2026-12-18: 1400 player calls (0 429), busiest 30 s 1, bar 1336, over");
    expect(JSON.parse((await getAppMeta("player_day"))!)).toEqual({
      day: "2026-12-18",
      calls: 1400,
      playerCalls: 1400,
      player429: 0,
      busiest30s: 1,
      bar: 1336,
      over: true,
    });
    const red = await call();
    expect(red.status).toBe(500);
    expect((await red.json()).reasons).toEqual(["player-day"]);
    const after = await call();
    expect(after.status).toBe(200);
    // The clean day is the new bar.
    expect(await getAppMeta("player_day_bar")).toBe("1400");
  });

  it("the same day read again records nothing more; a later day at the new bar stays green", async () => {
    await logDay(1400);
    await recordPlayerDay(NOW);
    await call();
    expect(await recordPlayerDay(NOW)).toBe("2026-12-18 already recorded");
    expect((await call()).status).toBe(200);
  });

  it("a day under the bar stays green and leaves the bar", async () => {
    await logDay(1200);
    await recordPlayerDay(NOW);
    expect((await call()).status).toBe(200);
    expect(await getAppMeta("player_day_bar")).toBeNull();
  });

  it("a day over the bar with player 429s is red once and leaves the bar where it was", async () => {
    await logDay(1500, { status429: 2 });
    await recordPlayerDay(NOW);
    expect((await (await call()).json()).reasons).toEqual(["player-day"]);
    expect(await getAppMeta("player_day_bar")).toBeNull();
  });
});
