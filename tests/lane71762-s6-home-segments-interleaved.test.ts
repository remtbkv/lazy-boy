// Lane 71762, scenario 6 (new on the P2/P3 port line, fix/71730-port): after interleaved harvests, each of six
// users' Home payload, search payloads, all-time card and history segments hold that user's plays and no one
// else's, and their numbers are that user's own.
//
// Six users enrolled the production way (lane71762-world.ts), then two simulated UTC days across a month edge
// (Nov 30 and Dec 1, so each user has two month segments). All six listen at once, twice a day (08:00 and 20:00,
// sessions of 15 to 45 minutes, so each user's count is their own), and the cron tick's production wiring
// (liveTickDeps) runs every 2 minutes across those windows, its user steps concurrent under Promise.allSettled;
// beside it, in the same await, one user's open tab POSTs /api/sync with x-sync: load (runOpenApp, the second
// harvest path) and another user's browser reads its current month's segment while the writes land. The step
// deadlines are a third of PHASE3_TICK's (5 s a step, a 6 s reply, a rescan only with 1 s left), as lane 71716's
// scenario 2 scales them. Then, per user: the stored Home payload, /home, the
// two search payloads, the history actions, the all-time totals against a recompute over the user's own file,
// every manifest segment through /api/search/h/[segment] (also with each other user's version string), Home's
// client-side SegmentHistory merge against the single history body, and the userCache keys. Last, plays for F1
// alone: only F1's manifest, payload and totals move. Local files and a scripted Spotify only.
import "./lane71762-env";
import { pagePost } from "./page-user";
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./lane71762-world")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./lane71762-world")).nextServerMock(await orig()));
vi.mock("@libsql/client", async (orig) => (await import("./lane71762-meter")).meteredLibsql(await orig()));
vi.mock("next/cache", async () => await import("./stubs/next-cache-faithful"));
// Hundreds of store round trips a test: on a loaded Mac (load average near 100 on Dec 19) the default 15 s is too short.
vi.setConfig({ testTimeout: 600_000 });

import { __cache } from "./stubs/next-cache-faithful";
import { Browser, dbQuery, enrollAll, inBrowser, installFetch, MARKERS, markerOf, outcomeText, PEOPLE, playsEndedBy, request, run, saveOut, SESSIONS, spotify, type Person, type World } from "./lane71762-world";
import type { HistoryManifest, HistorySegment } from "@/lib/history-segments";
import type { SearchKV } from "@/lib/search-cache";
import { HISTORY_SEGMENT_SHAPE } from "@/lib/search-shape";
import { userStorageName } from "@/lib/user-storage";

const DAY_A = Date.UTC(2026, 10, 30, 0, 0, 0);
const DAY_B = Date.UTC(2026, 11, 1, 0, 0, 0);
const TICK_MS = 2 * 60_000;
const END = DAY_B + 86_400_000 + 15 * 60_000;
const CONFIG = { stepMs: 5_000, replyMs: 6_000, rescanMinLeftMs: 1_000 };
/** Each person's listening day in this scenario: two sessions everyone shares, of their own length. */
const S6_SESSIONS: Record<Person, [number, number][]> = {
  REM: [[8 * 60, 45], [20 * 60, 45]],
  F1: [[8 * 60, 39], [20 * 60, 39]],
  F2: [[8 * 60, 33], [20 * 60, 33]],
  F3: [[8 * 60, 27], [20 * 60, 27]],
  F4: [[8 * 60, 21], [20 * 60, 21]],
  F5: [[8 * 60, 15], [20 * 60, 15]],
};
/** The tick windows of a day: from 5 minutes before each session block to 20 minutes after it. */
const WINDOWS: [number, number][] = [[7 * 60 + 55, 9 * 60 + 5], [19 * 60 + 55, 21 * 60 + 5]];
let w: World;
const leaksDuring: string[] = [];
const tickErrors: string[] = [];
let syncPosts = 0;
let syncRan = 0;
let ticks = 0;

const dbOf = (p: Person) => (p === "REM" ? "lazyboy" : `lb-u-${w.uid[p]}`);
const foreign = (p: Person, text: string) => MARKERS.filter((m) => m !== markerOf(p) && text.includes(m));

/** Plays of `p` that Spotify's script ended on day A and day B (all of them by END). */
function expectedPlays(p: Person): number {
  const keep = spotify.dayStart;
  let n = 0;
  for (const d of [DAY_A, DAY_B]) {
    spotify.dayStart = d;
    n += playsEndedBy(p, d + 86_400_000).length;
  }
  spotify.dayStart = keep;
  return n;
}

async function store(p: Person) {
  const { forUserAt } = await import("@/lib/db");
  const { mintUid } = await import("@/lib/identity");
  return forUserAt(mintUid(w.uid[p]), dbOf(p));
}

/** The all-time totals recomputed over the user's own file, ALLTIME_RECOMPUTE_SQL's SELECT (db.ts) as a read. */
async function recomputedAllTime(p: Person) {
  const real = "(context_type IS NULL OR context_type <> 'backfill') AND skipped = 0";
  const [r] = await dbQuery(
    dbOf(p),
    `SELECT COUNT(CASE WHEN ${real} THEN 1 END) AS plays,
            COUNT(DISTINCT CASE WHEN ${real} THEN track_id END) AS uniqueTracks,
            COALESCE(SUM(CASE WHEN ${real} THEN listened_ms END), 0) AS durationMs,
            MIN(CASE WHEN ${real} THEN played_at END) AS since
     FROM plays`,
  );
  return { plays: Number(r.plays), uniqueTracks: Number(r.uniqueTracks), durationMs: Number(r.durationMs), since: r.since == null ? null : String(r.since) };
}

const segUrl = (seg: string, v: string) => `/api/search/h/${seg}?v=${encodeURIComponent(v)}&s=${HISTORY_SEGMENT_SHAPE}`;
async function getSegment(b: Browser, seg: string, v: string) {
  return run(b, async () => (await import("@/app/api/search/h/[segment]/route")).GET(request(segUrl(seg, v)), { params: Promise.resolve({ segment: seg }) }));
}

async function oneTick(i: number): Promise<void> {
  const { liveTickDeps } = await import("@/lib/sync/tick-deps");
  const { runTick, PHASE3_TICK } = await import("@/lib/sync/tick");
  const afters: Promise<unknown>[] = [];
  const deps = { ...liveTickDeps(async () => {}), after: (x: Promise<unknown>) => void afters.push(x), budgetMode: async () => "normal" as const, config: { ...PHASE3_TICK, signups: "invite" as const, ...CONFIG } };
  // One user's open tab syncs on load in the same await as the tick; another user reads a segment meanwhile.
  const tabs = [PEOPLE[i % 6]];
  const reader = PEOPLE[(i + 3) % 6];
  const month = new Date(Date.now()).toISOString().slice(0, 7);
  const jobs: Promise<unknown>[] = [
    runTick(deps, `Bearer ${process.env.CRON_SECRET}`).then((r) => {
      if (r.status !== 200) tickErrors.push(`${new Date(Date.now()).toISOString()} tick ${r.status}`);
    }),
    ...tabs.map(async (p) => {
      const tab = w.browsers[p].tab(`${p}-tab`);
      tab.extra.set("x-sync", "load");
      const o = await run(tab, async () => (await import("@/app/api/sync/route")).POST(pagePost("/api/sync", w.uid[p])));
      syncPosts++;
      if (o.kind === "response" && /"ran":true/.test(o.text)) syncRan++;
      if (o.kind !== "response" || o.status !== 200) tickErrors.push(`${p} sync ${outcomeText(o).slice(0, 120)}`);
    }),
    (async () => {
      const m = await (await store(reader)).getHistoryManifest();
      const row = m.segments.find(([s]) => s === month);
      if (!row) return;
      const o = await getSegment(w.browsers[reader], month, `${m.epoch}.${row[1]}`);
      for (const x of foreign(reader, outcomeText(o))) leaksDuring.push(`${reader} ${month} at ${new Date(Date.now()).toISOString()}: ${x}`);
    })(),
  ];
  await Promise.all(jobs);
  await Promise.allSettled(afters);
}

beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  installFetch();
  // Everyone enrolls on the simulated clock, the evening before day A: a session minted on the real
  // clock (Dec 19) would be from the future on Nov 30, and every gated read would answer 401.
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  vi.setSystemTime(DAY_A - 2 * 3_600_000);
  w = await enrollAll();
  for (const p of PEOPLE) SESSIONS[p] = S6_SESSIONS[p];
  const t0 = performance.now();
  let i = 0;
  for (const day of [DAY_A, DAY_B]) {
    spotify.dayStart = day;
    for (const [from, to] of WINDOWS) {
      for (let t = day + from * 60_000; t < day + to * 60_000; t += TICK_MS) {
        vi.setSystemTime(t);
        await oneTick(i++);
      }
    }
  }
  for (let t = DAY_B + 86_400_000; t < END; t += TICK_MS) {
    vi.setSystemTime(t);
    await oneTick(i++);
  }
  ticks = i;
  saveOut("s6-run.json", { ticks: i, ms: Math.round(performance.now() - t0), syncPosts, syncRan, tickErrors: tickErrors.length, leaksDuring: leaksDuring.length });
}, 3_000_000);


describe("scenario 6: after interleaved harvests, each user's Home, search, all-time card and segments are theirs alone", () => {
  it("the harvests interleaved and every tick and load sync answered 200; no segment read during them carried another user's song", () => {
    expect(tickErrors).toEqual([]);
    expect(syncPosts).toBe(ticks);
    expect(syncRan).toBeGreaterThan(0);
    expect(leaksDuring).toEqual([]);
  });

  it("each user's every play over both days landed in their own database, and only there", async () => {
    for (const p of PEOPLE) {
      const got = Number((await dbQuery(dbOf(p), "SELECT count(*) AS n FROM plays"))[0].n);
      expect({ p, got }).toEqual({ p, got: expectedPlays(p) });
      const names = (await dbQuery(dbOf(p), "SELECT name FROM tracks")).map((r) => String(r.name)).join(" ");
      expect(foreign(p, names), `${p}'s tracks`).toEqual([]);
    }
  }, 600_000);

  it("the stored Home payload: own songs only, its all-time totals equal a recompute over the user's own file, its days sum to them", async () => {
    for (const p of PEOPLE) {
      const s = await store(p);
      const payload = await s.getHomePayload();
      expect(payload, `${p} has a payload`).not.toBeNull();
      const text = JSON.stringify(payload);
      expect(foreign(p, text), `${p}'s payload`).toEqual([]);
      expect(text, `${p}'s payload names their own songs`).toContain(markerOf(p));
      const want = await recomputedAllTime(p);
      expect({ p, allTime: payload!.allTime }).toEqual({ p, allTime: want });
      expect({ p, stored: await s.getAllTimeStats() }).toEqual({ p, stored: want });
      expect({ p, days: payload!.daily.reduce((a, d) => a + d.plays, 0) }).toEqual({ p, days: want.plays });
    }
  }, 600_000);

  it("/home renders each user's own all-time card and songs, no other user's", async () => {
    for (const p of PEOPLE) {
      const o = await run(w.browsers[p], async () => (await import("@/app/(app)/home/page")).default());
      const text = outcomeText(o);
      expect(o.kind, `${p} /home: ${text.slice(0, 200)}`).toBe("value");
      expect(foreign(p, text)).toEqual([]);
      expect(text).toContain(markerOf(p));
      const card = /\{"plays":(\d+),"durationMs":(\d+),"since":/.exec(text);
      const want = await recomputedAllTime(p);
      expect({ p, card: card && [Number(card[1]), Number(card[2])] }).toEqual({ p, card: [want.plays, want.durationMs] });
    }
  }, 600_000);

  it("the search payloads, the history actions and the all-time list answer each user with their own songs and counts", async () => {
    for (const p of PEOPLE) {
      const want = await recomputedAllTime(p);
      for (const r of ["library", "history"]) {
        const route = () => (r === "library" ? import("@/app/api/search/library/route") : import("@/app/api/search/history/route"));
        const o = await run(w.browsers[p], async () => (await route()).GET(request(`/api/search/${r}`)));
        const t = outcomeText(o);
        expect(foreign(p, t), `${p} ${r}`).toEqual([]);
        expect(t, `${p} ${r}`).toContain(markerOf(p));
        if (o.kind === "response") expect((JSON.parse(o.text) as { u: string }).u).toBe(w.uid[p]);
      }
      const rows = await inBrowser(w.browsers[p], async () => (await import("@/app/(app)/history-actions")).allTimePlaysAction());
      expect(foreign(p, JSON.stringify(rows))).toEqual([]);
      expect({ p, sum: rows.reduce((a, r) => a + r.plays, 0) }).toEqual({ p, sum: want.plays });
      // searchHistory matches a track's name or artist, not its album (db.ts:1875).
      for (const q of ["only-song", "only-artist"]) {
        const o = await run(w.browsers[p], async () => (await import("@/app/(app)/history-actions")).searchPlaysAction(q));
        expect(foreign(p, outcomeText(o)), `${p} search ${q}`).toEqual([]);
        expect(outcomeText(o), `${p} search ${q}`).toContain(markerOf(p));
      }
      for (const day of ["2026-11-30", "2026-12-01"]) {
        const o = await run(w.browsers[p], async () => (await import("@/app/(app)/history-actions")).dayTracksAction(day));
        expect(foreign(p, outcomeText(o)), `${p} ${day}`).toEqual([]);
      }
    }
  }, 600_000);

  it("each user's manifest names their own epoch and two months, and each count is their own rows of that month", async () => {
    const epochs = new Set<string>();
    for (const p of PEOPLE) {
      const m = await (await store(p)).getHistoryManifest();
      epochs.add(m.epoch);
      expect({ p, segs: m.segments.map(([s]) => s) }).toEqual({ p, segs: ["2026-12", "2026-11"] });
      for (const [seg, , n] of m.segments) {
        const [r] = await dbQuery(dbOf(p), "SELECT count(*) AS n FROM plays WHERE substr(played_at, 1, 7) = ?", [seg]);
        expect({ p, seg, n }).toEqual({ p, seg, n: Number(r.n) });
      }
    }
    expect(epochs.size).toBe(PEOPLE.length);
  }, 600_000);

  it("every segment through /api/search/h/ answers each user their own body at the manifest's version, with their own plays", async () => {
    for (const p of PEOPLE) {
      const m = await (await store(p)).getHistoryManifest();
      for (const [seg, v, n] of m.segments) {
        const o = await getSegment(w.browsers[p], seg, `${m.epoch}.${v}`);
        expect(o.kind === "response" && o.status, `${p} ${seg}`).toBe(200);
        if (o.kind !== "response") continue;
        expect(o.headers.get("x-segment-version"), `${p} ${seg} served the asked version`).toBeNull();
        expect(o.headers.get("cache-control")).toBe("private, no-store");
        const body = JSON.parse(o.text) as HistorySegment;
        expect({ u: body.u, seg: body.seg, v: body.v, n: body.n }).toEqual({ u: w.uid[p], seg, v: `${m.epoch}.${v}`, n });
        expect(foreign(p, o.text), `${p} ${seg}`).toEqual([]);
        expect(body.tracks.every(([name]) => name.startsWith(markerOf(p))), `${p} ${seg} tracks`).toBe(true);
        const [r] = await dbQuery(dbOf(p), "SELECT count(*) AS n FROM plays WHERE substr(played_at, 1, 7) = ? AND (skipped IS NULL OR skipped = 0)", [seg]);
        expect({ p, seg, plays: body.plays.length }).toEqual({ p, seg, plays: Number(r.n) });
      }
      // A month this user has no plays in is not in their manifest: 404, whoever else has one.
      const none = await getSegment(w.browsers[p], "2026-10", `${m.epoch}.1`);
      expect(none.kind === "response" && none.status).toBe(404);
    }
  }, 600_000);

  it("a user asking with another user's version string gets their own body and their own version, never the other's", async () => {
    const mf = Object.fromEntries(await Promise.all(PEOPLE.map(async (p) => [p, await (await store(p)).getHistoryManifest()]))) as Record<Person, HistoryManifest>;
    const bad: string[] = [];
    for (const p of PEOPLE) {
      for (const q of PEOPLE.filter((x) => x !== p)) {
        for (const [seg, v] of mf[q].segments) {
          const o = await getSegment(w.browsers[p], seg, `${mf[q].epoch}.${v}`);
          const own = mf[p].segments.find(([s]) => s === seg)!;
          const ok =
            o.kind === "response" &&
            o.status === 200 &&
            (JSON.parse(o.text) as HistorySegment).u === w.uid[p] &&
            o.headers.get("x-segment-version") === `${mf[p].epoch}.${own[1]}` &&
            !foreign(p, o.text).length;
          if (!ok) bad.push(`${p} with ${q}'s ${seg} version: ${outcomeText(o).slice(0, 160)}`);
        }
      }
    }
    expect(bad).toEqual([]);
  }, 600_000);

  it("Home's SegmentHistory in each user's browser merges their own segments into the single history body's plays, and stores them under their own name", async () => {
    const { SegmentHistory } = await import("@/lib/search-pair");
    const browserDbs = new Map<string, Map<string, unknown>>();
    const kvFor = (uid: string): SearchKV => {
      const name = userStorageName(uid, "lb-search");
      const map = browserDbs.get(name) ?? new Map<string, unknown>();
      browserDbs.set(name, map);
      return {
        keys: async () => [...map.keys()],
        get: async (k) => map.get(k),
        replace: async (k, v, drop) => {
          [...map.keys()].filter(drop).forEach((x) => map.delete(x));
          map.set(k, v);
        },
        del: async (ks) => ks.forEach((k) => map.delete(k)),
        clear: async () => map.clear(),
      };
    };
    for (const p of PEOPLE) {
      const s = await store(p);
      const manifest = await s.getHistoryManifest();
      const h = new SegmentHistory({
        uid: w.uid[p],
        manifest,
        kv: kvFor(w.uid[p]),
        idle: (cb) => void setTimeout(cb, 0),
        fetch: async (url) => {
          const u = new URL(url, "http://127.0.0.1:3000");
          const seg = decodeURIComponent(u.pathname.split("/").pop()!);
          const o = await getSegment(w.browsers[p], seg, u.searchParams.get("v")!);
          if (o.kind !== "response") throw new Error(outcomeText(o));
          return { ok: o.status === 200, status: o.status, headers: o.headers, text: async () => o.text };
        },
      });
      const merged = await h.fetch();
      expect(merged, `${p} merged`).not.toBeNull();
      expect(merged!.tracks.every(([name]) => name.startsWith(markerOf(p))), `${p} merged tracks`).toBe(true);
      const single = await run(w.browsers[p], async () => (await import("@/app/api/search/history/route")).GET(request("/api/search/history")));
      const body = JSON.parse(single.kind === "response" ? single.text : "{}") as { plays: unknown[] };
      expect({ p, merged: merged!.plays.length }).toEqual({ p, merged: body.plays.length });
    }
    expect([...browserDbs.keys()].sort()).toEqual(PEOPLE.map((p) => userStorageName(w.uid[p], "lb-search")).sort());
    for (const p of PEOPLE) {
      const recs = [...browserDbs.get(userStorageName(w.uid[p], "lb-search"))!.values()] as { u: string; text: string }[];
      expect(recs.length).toBe(2);
      expect(recs.every((r) => r.u === w.uid[p] && !foreign(p, r.text).length)).toBe(true);
    }
  }, 600_000);

  it("every userCache entry, the segment bodies' included, is keyed and called with one uid", () => {
    const keys = __cache.keys();
    expect(keys.some((k) => k.includes(",history-segment,"))).toBe(true);
    const uids = new Set(Object.values(w.uid));
    const bad: string[] = [];
    for (const k of keys) {
      // Lane 71763: `[^]` for the dotAll flag's `.`, as converge's lane71716-s3 writes it (its ES2017 test typecheck).
      const m = /-u,([^,]+),([a-z2-7]{12}),([^,]*),[^]*-(\[[^]*\])$/.exec(k) ?? /-u,([^,]+),([a-z2-7]{12}),([^,-]*)[^]*?-(\[[^]*\])$/.exec(k);
      if (!m) {
        bad.push(`unparsed key …${k.slice(-120)}`);
        continue;
      }
      const [, name, uid, , args] = m;
      if (!uids.has(uid)) bad.push(`${name}: key for unknown uid ${uid}`);
      if (JSON.parse(args)[0] !== uid) bad.push(`${name}: key uid ${uid} called with ${JSON.parse(args)[0]}`);
    }
    expect(bad).toEqual([]);
  });

  it("plays for F1 alone move F1's month, payload and totals, and no other user's manifest, payload or totals", async () => {
    const snap = async () =>
      Object.fromEntries(
        await Promise.all(
          PEOPLE.map(async (p) => {
            const s = await store(p);
            return [p, { manifest: await s.getHistoryManifest(), allTime: (await s.getHomePayload())?.allTime, stored: await s.getAllTimeStats() }];
          }),
        ),
      ) as Record<Person, { manifest: HistoryManifest; allTime: unknown; stored: unknown }>;
    const before = await snap();
    // Three more songs for F1 at 00:30 the next day (minutes counted from Dec 1), nobody else playing.
    SESSIONS.F1 = [...SESSIONS.F1, [24 * 60 + 30, 9]];
    for (let t = END; t < DAY_B + 86_400_000 + 60 * 60_000; t += TICK_MS) {
      vi.setSystemTime(t);
      await oneTick(0);
    }
    const after = await snap();
    for (const p of PEOPLE.filter((x) => x !== "F1")) expect({ p, after: after[p] }).toEqual({ p, after: before[p] });
    const [, v0, n0] = before.F1.manifest.segments[0];
    const [seg, v1, n1] = after.F1.manifest.segments[0];
    expect({ seg, n: n1, moved: v1 > v0 }).toEqual({ seg: "2026-12", n: n0 + 3, moved: true });
    expect(after.F1.allTime).toEqual(await recomputedAllTime("F1"));
    expect((after.F1.stored as { plays: number }).plays).toBe((before.F1.stored as { plays: number }).plays + 3);
    const old = await getSegment(w.browsers.F1, "2026-12", `${before.F1.manifest.epoch}.${v0}`);
    expect(old.kind === "response" && [old.status, old.headers.get("x-segment-version")]).toEqual([200, `${after.F1.manifest.epoch}.${v1}`]);
  }, 600_000);
});
