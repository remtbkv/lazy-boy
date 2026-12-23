// Lane 71716, scenarios 2 and 5 (the production line, 2bc26885): the cron tick's production wiring
// (src/lib/sync/tick-deps.ts liveTickDeps: the claim on the app database, auth.ts tokenForTick over
// the encrypted token rows, forUserAt's stores, the real Spotify client) fans out over six enrolled
// users through one simulated UTC day, a tick a minute as the two pingers make them. Each person's
// Spotify plays their own day. Three failures land on three friends (PLAN A3): F2's grant revoked
// (invalid_grant) from 07:00, F3's recently-played answering 429 from 07:40 to 07:50, F4's
// /me/player hanging from 10:00 to 10:30. The step deadlines are PHASE3_TICK's divided by ten
// (1.5 s a step, a reply within 2 s, a rescan only with 1 s left) so a hang costs seconds, not
// minutes. Per tick: Spotify calls per person, store statements, rows returned and rows written
// per database (lane71716-meter.ts), saved to out/ for the report (scenario 5).
import "./lane71716-env";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./lane71716-world")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./lane71716-world")).nextServerMock(await orig()));
vi.mock("@libsql/client", async (orig) => (await import("./lane71716-meter")).meteredLibsql(await orig()));
vi.mock("next/cache", async () => await import("./stubs/next-cache-faithful"));

import { meter, meterSnapshot, resetMeter } from "./lane71716-meter";
import { appQuery, dbQuery, dumpText, enrollAll, installFetch, MARKERS, markerOf, PEOPLE, playsEndedBy, saveOut, spotify, type Person, type World } from "./lane71716-world";

const HOURS = Number(process.env.LB71716_HOURS ?? 24);
const DAY0 = Date.UTC(2026, 11, 20, 0, 0, 0);
const TICK_MS = 60_000;
const F2_DEAD_AT = DAY0 + 7 * 3_600_000;
const F3_429 = [DAY0 + (7 * 60 + 40) * 60_000, DAY0 + (7 * 60 + 50) * 60_000];
const F4_HANG = [DAY0 + 10 * 3_600_000, DAY0 + 10.5 * 3_600_000];
const CONFIG = { stepMs: 1_500, replyMs: 2_000, rescanMinLeftMs: 1_000 };

type TickRow = {
  t: number;
  replyMs: number;
  status: number;
  steps: { uid: string; outcome: string; added?: number }[];
  rescan?: string;
  calls: Partial<Record<Person, Record<string, number>>>;
  store: Record<string, { stmts: number; rows: number; written: number }>;
};

let w: World;
const ticks: TickRow[] = [];
let dayError: unknown = null;
const personOfUid = (uid: string) => PEOPLE.find((p) => w.uid[p] === uid)!;
const dbOf = (p: Person) => (p === "REM" ? "lazyboy" : `lb-u-${w.uid[p]}`);

async function oneTick(): Promise<TickRow> {
  const { liveTickDeps } = await import("@/lib/sync/tick-deps");
  const { runTick, PHASE3_TICK } = await import("@/lib/sync/tick");
  const afters: Promise<unknown>[] = [];
  const live = liveTickDeps(async () => {});
  const deps = { ...live, after: (x: Promise<unknown>) => void afters.push(x), budgetMode: async () => "normal" as const, config: { ...PHASE3_TICK, signups: "invite" as const, ...CONFIG } };
  const t = Date.now();
  const c0 = spotify.calls.length;
  resetMeter();
  meter.on = true;
  const t0 = performance.now();
  const r = await runTick(deps, `Bearer ${process.env.CRON_SECRET}`);
  const replyMs = performance.now() - t0;
  await Promise.allSettled(afters);
  meter.on = false;
  const calls: TickRow["calls"] = {};
  for (const c of spotify.calls.slice(c0)) {
    if (c.person === "NOBODY") continue;
    const m = (calls[c.person] ??= {});
    m[c.path] = (m[c.path] ?? 0) + 1;
  }
  return {
    t,
    replyMs: Math.round(replyMs),
    status: r.status,
    steps: (r.detail?.steps ?? []).map((s) => ({ uid: s.uid, outcome: s.outcome, ...(s.added !== undefined ? { added: s.added } : {}) })),
    ...(r.detail?.rescan ? { rescan: r.detail.rescan } : {}),
    calls,
    store: meterSnapshot(),
  };
}

beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  installFetch();
  // Enrolment runs on the simulated clock, half an hour before DAY0 (lane 71758, continued by
  // 71830): it ran on the wall clock, so each token's hour started at the real time of the run,
  // and once the wall clock passed F2_DEAD_AT (Dec 20, 07:00 UTC) F2's first refresh after its
  // revocation came later than an hour after it, and the case below failed on every line.
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  vi.setSystemTime(DAY0 - 30 * 60_000);
  w = await enrollAll();
  spotify.dayStart = DAY0;
  try {
    for (let t = DAY0; t < DAY0 + HOURS * 3_600_000 + 15 * 60_000; t += TICK_MS) {
      vi.setSystemTime(t);
      if (t >= F2_DEAD_AT) spotify.dead.add("F2");
      if (t >= F3_429[0] && t < F3_429[1]) spotify.rateLimited.set("F3", 1);
      else spotify.rateLimited.delete("F3");
      if (t >= F4_HANG[0] && t < F4_HANG[1]) spotify.hangPlayer.add("F4");
      else spotify.hangPlayer.delete("F4");
      ticks.push(await oneTick());
    }
  } catch (e) {
    dayError = e;
  }
  vi.useRealTimers();
  saveOut("s2-ticks.json", { uids: w.uid, ticks });
}, 1_800_000);

afterAll(() => vi.useRealTimers());

const stepsOf = (p: Person) => ticks.flatMap((k) => k.steps.filter((s) => s.uid === w.uid[p]).map((s) => ({ ...s, t: k.t })));
const end = () => DAY0 + HOURS * 3_600_000;

describe("scenario 2: the tick fans out over six users for a simulated day", () => {
  it("the day ran to its end", () => {
    expect(dayError).toBeNull();
    expect(ticks.length).toBe(HOURS * 60 + 15);
  });

  it("every tick answered 200 within the reply deadline, the hang included", () => {
    const slow = ticks.filter((k) => k.replyMs > CONFIG.replyMs + 750 || k.status !== 200).map((k) => ({ at: new Date(k.t).toISOString(), ms: k.replyMs, status: k.status }));
    expect(slow).toEqual([]);
  });

  it("each healthy user's every play landed in their own database, and only there", async () => {
    for (const p of ["REM", "F1", "F3", "F4", "F5"] as Person[]) {
      const want = playsEndedBy(p, end()).length;
      const got = Number((await dbQuery(dbOf(p), "SELECT count(*) AS n FROM plays"))[0].n);
      expect({ p, got }).toEqual({ p, got: want });
    }
    for (const p of PEOPLE) {
      const text = await dumpText(dbOf(p));
      expect(text, `${p}'s database holds their own marker`).toContain(markerOf(p));
      for (const m of MARKERS.filter((m) => m !== markerOf(p))) expect(text.includes(m), `${p}'s database holds ${m}`).toBe(false);
    }
  });

  it("F2's revoked grant costs F2 alone: stopped with an event, their earlier plays kept, nobody else touched", async () => {
    const f2 = stepsOf("F2");
    expect(f2.filter((s) => s.outcome === "invalid-grant").length).toBe(1);
    expect(f2.filter((s) => s.t > F2_DEAD_AT + 60 * 60_000).length).toBe(0);
    const before = playsEndedBy("F2", F2_DEAD_AT - 30 * 60_000).length;
    expect(Number((await dbQuery(dbOf("F2"), "SELECT count(*) AS n FROM plays"))[0].n)).toBe(before);
    expect(["needs_reconnect", "revoked"]).toContain(String((await appQuery("SELECT status FROM users WHERE uid = ?", [w.uid.F2]))[0].status));
    const events = await appQuery("SELECT uid, code FROM events ORDER BY id");
    expect(events.filter((e) => e.code === "grant-wide")).toEqual([]);
    expect(events.filter((e) => e.uid !== w.uid.F2)).toEqual([]);
    for (const p of ["REM", "F1", "F3", "F4", "F5"] as Person[]) {
      // F3's own 429 window (07:40-07:50) is F3's cost, asserted in its own test below.
      const own429 = (t: number) => p === "F3" && t >= F3_429[0] && t < F3_429[1];
      const bad = stepsOf(p).filter((s) => s.t >= F2_DEAD_AT && s.t < F2_DEAD_AT + 3_600_000 && s.outcome !== "ok" && !own429(s.t));
      expect({ p, bad }).toEqual({ p, bad: [] });
    }
  });

  it("F4's hung Spotify costs F4 alone: F4 times out, every other step in those ticks is ok", () => {
    const window = ticks.filter((k) => k.t >= F4_HANG[0] && k.t < F4_HANG[1]);
    expect(window.flatMap((k) => k.steps).filter((s) => s.uid === w.uid.F4).every((s) => s.outcome === "timeout")).toBe(true);
    expect(window.flatMap((k) => k.steps).some((s) => s.uid === w.uid.F4)).toBe(true);
    const others = window.flatMap((k) => k.steps.filter((s) => s.uid !== w.uid.F4 && s.uid !== w.uid.F2).map((s) => ({ p: personOfUid(s.uid), outcome: s.outcome, at: new Date(k.t).toISOString() })));
    expect(others.filter((s) => s.outcome !== "ok")).toEqual([]);
  });

  it("F3's 429 marks nobody else failed: no other user backed off, and every user ends active with no failures", async () => {
    const window = ticks.filter((k) => k.t >= F3_429[0] && k.t < F3_429[1] + 5 * 60_000);
    const others = window.flatMap((k) => k.steps.filter((s) => s.uid !== w.uid.F3 && s.uid !== w.uid.F2));
    expect(others.filter((s) => !["ok", "rate-limited"].includes(s.outcome))).toEqual([]);
    const rows = await appQuery("SELECT uid, status FROM users ORDER BY uid");
    const q = await appQuery("SELECT uid, failures, state FROM sync_state ORDER BY uid");
    for (const p of ["REM", "F1", "F3", "F4", "F5"] as Person[]) {
      expect(rows.find((r) => r.uid === w.uid[p])?.status).toBe("active");
      expect(q.find((r) => r.uid === w.uid[p])?.failures).toBe(0);
    }
    saveOut("s2-429-window.json", window.map((k) => ({ at: new Date(k.t).toISOString(), steps: k.steps.map((s) => ({ p: personOfUid(s.uid), outcome: s.outcome })) })));
  });

  it("scenario 5: per-user cost per tick and per day, saved for the report", () => {
    const perUser: Record<string, unknown> = {};
    for (const p of PEOPLE) {
      const calls: Record<string, number> = {};
      for (const k of ticks) for (const [path, n] of Object.entries(k.calls[p] ?? {})) calls[path] = (calls[path] ?? 0) + n;
      const db = dbOf(p);
      const store = ticks.reduce((a, k) => ({ stmts: a.stmts + (k.store[db]?.stmts ?? 0), rows: a.rows + (k.store[db]?.rows ?? 0), written: a.written + (k.store[db]?.written ?? 0) }), { stmts: 0, rows: 0, written: 0 });
      const maxTick = ticks.reduce((m, k) => Math.max(m, k.store[db]?.stmts ?? 0), 0);
      const maxRows = ticks.reduce((m, k) => Math.max(m, k.store[db]?.rows ?? 0), 0);
      const harvestTicks = ticks.filter((k) => k.steps.some((s) => s.uid === w.uid[p] && s.added !== undefined) && k.rescan !== w.uid[p]);
      const harvestStmts = harvestTicks.length ? +(harvestTicks.reduce((a, k) => a + (k.store[db]?.stmts ?? 0), 0) / harvestTicks.length).toFixed(1) : 0;
      const maxCalls = ticks.reduce((m, k) => Math.max(m, Object.values(k.calls[p] ?? {}).reduce((a, b) => a + b, 0)), 0);
      perUser[p] = {
        plays: playsEndedBy(p, end()).length,
        spotifyCallsDay: calls,
        spotifyCallsTotal: Object.values(calls).reduce((a, b) => a + b, 0),
        maxSpotifyCallsOneTick: maxCalls,
        storeDay: store,
        perTickMean: { stmts: +(store.stmts / ticks.length).toFixed(2), rows: +(store.rows / ticks.length).toFixed(2) },
        maxStmtsOneTick: maxTick,
        maxRowsOneTick: maxRows,
        rescans: ticks.filter((k) => k.rescan === w.uid[p]).length,
        harvestTicks: harvestTicks.length,
        meanStmtsOnAHarvestTick: harvestStmts,
      };
    }
    const app = ticks.reduce((a, k) => ({ stmts: a.stmts + (k.store.app?.stmts ?? 0), rows: a.rows + (k.store.app?.rows ?? 0), written: a.written + (k.store.app?.written ?? 0) }), { stmts: 0, rows: 0, written: 0 });
    const telemetry = ticks.reduce((a, k) => ({ stmts: a.stmts + (k.store.telemetry?.stmts ?? 0), written: a.written + (k.store.telemetry?.written ?? 0) }), { stmts: 0, written: 0 });
    const replies = ticks.map((k) => k.replyMs).sort((a, b) => a - b);
    const summary = {
      ticks: ticks.length,
      tickEveryMs: TICK_MS,
      config: CONFIG,
      perUser,
      appDatabaseDay: app,
      telemetryDay: telemetry,
      appPerTickMean: { stmts: +(app.stmts / ticks.length).toFixed(2), rows: +(app.rows / ticks.length).toFixed(2) },
      replyMs: { p50: replies[Math.floor(replies.length / 2)], p95: replies[Math.floor(replies.length * 0.95)], max: replies[replies.length - 1] },
    };
    saveOut("s5-budget.json", summary);
    expect(ticks.length).toBeGreaterThan(0);
  });
});
