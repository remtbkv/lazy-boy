// Lane 71762, scenario 7 (new on the P2/P3 port line, fix/71730-port): one browser, several people. A shared
// laptop signs in as F1, reads Home, search, now-playing and the history segments, and stores F1's segments the
// way Home does; F1 logs out there (Log out: every browser signed out, the token row deleted, and the sign-out
// form's clear of this browser's storage); F2 signs in on the same laptop; then F3 signs in over F2's session
// without logging out. At each step every read answers only the person the cookie names, an older tab of F1's
// on the laptop stores nothing of F2's, F1's logged-out account is not moved toward deletion by the ticks, and
// F1's own sign-in later resumes capture. Local files and a scripted Spotify only.
import "./lane71762-env";
import { logoutForm } from "./page-user";
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./lane71762-world")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./lane71762-world")).nextServerMock(await orig()));
vi.mock("@libsql/client", async (orig) => (await import("./lane71762-meter")).meteredLibsql(await orig()));
vi.mock("next/cache", async () => await import("./stubs/next-cache-faithful"));
// Hundreds of store round trips a test: on a loaded Mac (load average near 100 on Dec 19) the default 15 s is too short.
vi.setConfig({ testTimeout: 600_000 });

import { appQuery, Browser, dbQuery, enrollAll, installFetch, MARKERS, markerOf, outcomeText, PEOPLE, request, run, SESSION_COOKIE, SESSIONS, signIn, spotify, type Person, type World } from "./lane71762-world";
import type { HistoryManifest, HistorySegment } from "@/lib/history-segments";
import type { SearchKV } from "@/lib/search-cache";
import { HISTORY_SEGMENT_SHAPE } from "@/lib/search-shape";
import { clearUserDatabases, isSignedOutResponse, namesAnotherUser, userStorageName } from "@/lib/user-storage";

let w: World;
const LAPTOP = new Browser("LAPTOP");
const dbOf = (p: Person) => (p === "REM" ? "lazyboy" : `lb-u-${w.uid[p]}`);
const foreign = (p: Person, text: string) => MARKERS.filter((m) => m !== markerOf(p) && text.includes(m));

// The laptop's IndexedDB: one Map per database name, as Home's idbKV opens userStorageName(uid, "lb-search").
const laptopIdb = new Map<string, Map<string, unknown>>();
function kvOnLaptop(uid: string): SearchKV {
  const name = userStorageName(uid, "lb-search");
  const db = () => {
    const m = laptopIdb.get(name) ?? new Map<string, unknown>();
    laptopIdb.set(name, m);
    return m;
  };
  return {
    keys: async () => [...db().keys()],
    get: async (k) => db().get(k),
    replace: async (k, v, drop) => {
      const m = db();
      [...m.keys()].filter(drop).forEach((x) => m.delete(x));
      m.set(k, v);
    },
    del: async (ks) => ks.forEach((k) => db().delete(k)),
    clear: async () => db().clear(),
  };
}
// Lane 71763: typed as clearUserDatabases takes it; converge/final's test typecheck wants deleteDatabase's IDBOpenDBRequest.
const laptopFactory = {
  deleteDatabase: (n: string) => void laptopIdb.delete(n),
  databases: async () => [...laptopIdb.keys()].map((name) => ({ name })),
} as unknown as Parameters<typeof clearUserDatabases>[0];

async function store(p: Person) {
  const { forUserAt } = await import("@/lib/db");
  const { mintUid } = await import("@/lib/identity");
  return forUserAt(mintUid(w.uid[p]), dbOf(p));
}

const segUrl = (seg: string, v: string) => `/api/search/h/${seg}?v=${encodeURIComponent(v)}&s=${HISTORY_SEGMENT_SHAPE}`;
async function getSegment(b: Browser, seg: string, v: string) {
  return run(b, async () => (await import("@/app/api/search/h/[segment]/route")).GET(request(segUrl(seg, v)), { params: Promise.resolve({ segment: seg }) }));
}

/** Home's segment loader in browser `b`, for the page user `uid` with the manifest its page carried. */
async function segmentLoader(b: Browser, uid: string, manifest: HistoryManifest) {
  const { SegmentHistory } = await import("@/lib/search-pair");
  const answers: { status: number; text: string }[] = [];
  const h = new SegmentHistory({
    uid,
    manifest,
    kv: kvOnLaptop(uid),
    idle: (cb) => void setTimeout(cb, 0),
    fetch: async (url) => {
      const u = new URL(url, "http://127.0.0.1:3000");
      const o = await getSegment(b, decodeURIComponent(u.pathname.split("/").pop()!), u.searchParams.get("v")!);
      if (o.kind !== "response") throw new Error(outcomeText(o));
      answers.push({ status: o.status, text: o.text });
      return { ok: o.status === 200, status: o.status, headers: o.headers, text: async () => o.text };
    },
  });
  return { h, answers };
}

/** Every read Home and the chrome make, in browser `b`, as one text. */
async function readAll(b: Browser): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  out.home = outcomeText(await run(b, async () => (await import("@/app/(app)/home/page")).default()));
  out.library = outcomeText(await run(b, async () => (await import("@/app/api/search/library/route")).GET(request("/api/search/library"))));
  out.history = outcomeText(await run(b, async () => (await import("@/app/api/search/history/route")).GET(request("/api/search/history"))));
  out.nowPlaying = outcomeText(await run(b, async () => (await import("@/app/api/now-playing/route")).GET(request("/api/now-playing"))));
  out.dock = outcomeText(await run(b, async () => (await import("@/app/(app)/history-actions")).dockDataAction()));
  out.search = outcomeText(await run(b, async () => (await import("@/app/(app)/history-actions")).searchPlaysAction("only-song")));
  out.playlists = outcomeText(await run(b, async () => (await import("@/app/(app)/playlists/page")).default()));
  return out;
}

function expectOnly(p: Person, reads: Record<string, string>) {
  const leaks = Object.entries(reads).flatMap(([k, t]) => foreign(p, t).map((m) => `${k}: ${m}`));
  const missing = Object.entries(reads)
    .filter(([k, t]) => k !== "dock" && !t.includes(markerOf(p)))
    .map(([k, t]) => `${k}: ${t.slice(0, 120)}`);
  expect({ p, leaks, missing }).toEqual({ p, leaks: [], missing: [] });
}

async function tickFor(minutes: number) {
  const { liveTickDeps } = await import("@/lib/sync/tick-deps");
  const { runTick, PHASE3_TICK } = await import("@/lib/sync/tick");
  const steps: { uid: string; outcome: string }[] = [];
  for (let i = 0; i < minutes; i++) {
    vi.setSystemTime(Date.now() + 60_000);
    const afters: Promise<unknown>[] = [];
    const deps = { ...liveTickDeps(async () => {}), after: (x: Promise<unknown>) => void afters.push(x), budgetMode: async () => "normal" as const, config: { ...PHASE3_TICK, signups: "invite" as const } };
    const r = await runTick(deps, `Bearer ${process.env.CRON_SECRET}`);
    await Promise.allSettled(afters);
    steps.push(...(r.detail?.steps ?? []).map((s) => ({ uid: s.uid, outcome: s.outcome })));
  }
  return steps;
}

let f1Manifest: HistoryManifest;
let f1HistoryEtag = "";

beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  installFetch();
  w = await enrollAll();
  spotify.dayStart = Date.now() - 86_400_000;
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  vi.setSystemTime(Date.now());
  await tickFor(14);
  spotify.forcePlaying = true;
}, 120_000);

describe("scenario 7: a user switch in one browser", () => {
  it("F1 signs in on the shared laptop: every read is F1's, and Home's loader stores F1's segments under F1's name", async () => {
    expect(await signIn(LAPTOP, "F1")).not.toMatch(/error=/);
    expectOnly("F1", await readAll(LAPTOP));
    const h = await run(LAPTOP, async () => (await import("@/app/api/search/history/route")).GET(request("/api/search/history")));
    f1HistoryEtag = h.kind === "response" ? (h.headers.get("etag") ?? "") : "";
    expect(f1HistoryEtag).toContain(w.uid.F1);
    f1Manifest = await (await store("F1")).getHistoryManifest();
    const { h: loader } = await segmentLoader(LAPTOP, w.uid.F1, f1Manifest);
    const merged = await loader.fetch();
    expect(merged?.tracks.every(([name]) => name.startsWith(markerOf("F1")))).toBe(true);
    expect([...laptopIdb.keys()]).toEqual([userStorageName(w.uid.F1, "lb-search")]);
  });

  it("Log out on the laptop: the laptop and F1's own browser are signed out, F1's token row is gone, the next read is the signed-out 401", async () => {
    const o = await run(LAPTOP, async () => (await import("@/app/(app)/actions")).logout(logoutForm(w.uid.F1)));
    expect(o).toEqual({ kind: "redirect", to: expect.stringContaining("/signed-out") });
    // The sign-out form clears this browser's stores before it submits (user-storage.ts clearThisBrowser).
    await clearUserDatabases(laptopFactory, w.uid.F1);
    expect(laptopIdb.size).toBe(0);
    expect(LAPTOP.jar.has(SESSION_COOKIE)).toBe(false);
    expect((await appQuery("SELECT count(*) AS n FROM user_tokens WHERE uid = ?", [w.uid.F1]))[0].n).toBe(0);
    for (const b of [LAPTOP, w.browsers.F1]) {
      const r = await run(b, async () => (await import("@/app/api/search/history/route")).GET(request("/api/search/history")));
      expect(r.kind === "response" && r.status, b.name).toBe(401);
      if (r.kind === "response" && b === LAPTOP) expect(isSignedOutResponse({ status: r.status, headers: r.headers }), b.name).toBe(true);
    }
  });

  it("F2 signs in on the same laptop: every read is F2's, and F1's old ETag gets F2's 200, never a 304", async () => {
    expect(await signIn(LAPTOP, "F2")).not.toMatch(/error=/);
    expectOnly("F2", await readAll(LAPTOP));
    const r = await run(LAPTOP, async () => (await import("@/app/api/search/history/route")).GET(request("/api/search/history", { headers: { "if-none-match": f1HistoryEtag } })));
    expect(r.kind === "response" && r.status).toBe(200);
    expect(foreign("F2", outcomeText(r))).toEqual([]);
    const m = await (await store("F2")).getHistoryManifest();
    for (const [seg, v] of m.segments) {
      const s = await getSegment(LAPTOP, seg, `${m.epoch}.${v}`);
      expect(s.kind === "response" && (JSON.parse(s.text) as HistorySegment).u).toBe(w.uid.F2);
      expect(foreign("F2", outcomeText(s))).toEqual([]);
    }
  });

  it("F1's tab still open on the laptop: its segment loader refuses F2's bodies, which name another user, and stores nothing", async () => {
    const { h, answers } = await segmentLoader(LAPTOP, w.uid.F1, f1Manifest);
    expect(await h.fetch()).toBeNull();
    expect(answers.length).toBeGreaterThan(0);
    for (const a of answers.filter((x) => x.status === 200)) expect(namesAnotherUser(JSON.parse(a.text), w.uid.F1)).toBe(true);
    const f1Db = laptopIdb.get(userStorageName(w.uid.F1, "lb-search"));
    expect([...(f1Db?.values() ?? [])]).toEqual([]);
  });

  it("F3 signs in over F2's session without logging out: every read is F3's, and F2's capture carries on", async () => {
    expect(await signIn(LAPTOP, "F3")).not.toMatch(/error=/);
    expectOnly("F3", await readAll(LAPTOP));
    expect((await appQuery("SELECT count(*) AS n FROM user_tokens WHERE uid = ?", [w.uid.F2]))[0].n).toBe(1);
    const steps = await tickFor(3);
    expect(steps.filter((s) => s.uid === w.uid.F2).map((s) => s.outcome)).toContain("ok");
  });

  it("F1, logged out, is not moved toward deletion by 40 minutes of ticks; F1's own sign-in resumes capture into F1's database alone", async () => {
    const steps = await tickFor(40);
    const f1 = steps.filter((s) => s.uid === w.uid.F1).map((s) => s.outcome);
    expect(f1.filter((o) => o === "invalid-grant")).toEqual([]);
    expect((await appQuery("SELECT status FROM users WHERE uid = ?", [w.uid.F1]))[0].status).toBe("active");
    expect(await appQuery("SELECT code FROM events WHERE uid = ?", [w.uid.F1])).toEqual([]);
    const before = Number((await dbQuery(dbOf("F1"), "SELECT count(*) AS n FROM plays"))[0].n);
    expect(await signIn(w.browsers.F1, "F1")).not.toMatch(/error=/);
    spotify.forcePlaying = false;
    // Three songs for F1 starting now (minutes from the scripted day's start).
    SESSIONS.F1 = [...SESSIONS.F1, [Math.ceil((Date.now() - spotify.dayStart) / 60_000) + 1, 9]];
    await tickFor(14);
    expect(Number((await dbQuery(dbOf("F1"), "SELECT count(*) AS n FROM plays"))[0].n)).toBe(before + 3);
    for (const p of PEOPLE.filter((x) => x !== "F1")) {
      const names = (await dbQuery(dbOf(p), "SELECT name FROM tracks")).map((r) => String(r.name)).join(" ");
      expect(names.includes(markerOf("F1")), `${p}'s tracks`).toBe(false);
    }
  }, 180_000);
});
