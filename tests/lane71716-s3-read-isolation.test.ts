// Lane 71716, scenario 3 (the production line, 2bc26885): six users enrolled the production way,
// their plays and libraries landed by the tick itself, then every gated read path called as each
// of them with their real session cookie: the two search payloads (with each other's ETags), Home
// and its history actions, the playlists pages (with another user's playlist id), now-playing,
// and /usage. No answer to one user may carry another's marker. Then the cache keys userCache left
// in a stub keyed the way Next 16.2.6 keys, and the browser-storage names. The production line has
// no history segments (/api/search/h/ is P3, on local main only), so there is none to call here.
import "./lane71716-env";
import { pageUserHeader } from "@/lib/user-storage";
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./lane71716-world")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./lane71716-world")).nextServerMock(await orig()));
vi.mock("@libsql/client", async (orig) => (await import("./lane71716-meter")).meteredLibsql(await orig()));
vi.mock("next/cache", async () => await import("./stubs/next-cache-faithful"));

import { __cache } from "./stubs/next-cache-faithful";
import { enrollAll, installFetch, MARKERS, markerOf, outcomeText, PEOPLE, request, run, spotify, type Outcome, type Person, type World } from "./lane71716-world";
import { clearUserStorage, USER_DATA_NAMES, userStorageName } from "@/lib/user-storage";

const DAY0 = Date.UTC(2026, 11, 20, 0, 0, 0);
let w: World;
const seen: Record<string, Record<string, string>> = {};

const searchRoute = (r: string) => (r === "library" ? import("@/app/api/search/library/route") : import("@/app/api/search/history/route"));
const foreign = (p: Person, text: string) => MARKERS.filter((m) => m !== markerOf(p) && text.includes(m));
const plId = (p: Person) => `${p.toLowerCase()}-pl-1`;

async function as(p: Person, name: string, fn: () => Promise<unknown>): Promise<Outcome> {
  const o = await run(w.browsers[p], fn);
  (seen[p] ??= {})[name] = outcomeText(o).slice(0, 400);
  return o;
}

const READS: Record<string, (p: Person) => () => Promise<unknown>> = {
  "GET /api/search/library": () => async () => (await import("@/app/api/search/library/route")).GET(request("/api/search/library")),
  "GET /api/search/history": () => async () => (await import("@/app/api/search/history/route")).GET(request("/api/search/history")),
  "page /home": () => async () => (await import("@/app/(app)/home/page")).default(),
  "dockDataAction": () => async () => (await import("@/app/(app)/history-actions")).dockDataAction(),
  "allTimePlaysAction": () => async () => (await import("@/app/(app)/history-actions")).allTimePlaysAction(),
  "dayTracksAction": () => async () => (await import("@/app/(app)/history-actions")).dayTracksAction("2026-12-20"),
  "searchPlaysAction": () => async () => (await import("@/app/(app)/history-actions")).searchPlaysAction("only-song"),
  "page /playlists": () => async () => (await import("@/app/(app)/playlists/page")).default(),
  "page /playlists/[own id]": (p) => async () => (await import("@/app/(app)/playlists/[id]/page")).default({ params: Promise.resolve({ id: plId(p) }) }),
  "GET /api/now-playing": () => async () => (await import("@/app/api/now-playing/route")).GET(request("/api/now-playing")),
};
// The reads whose answer must show the user's own marker (the positive control).
const OWN = ["GET /api/search/library", "GET /api/search/history", "page /home", "allTimePlaysAction", "dayTracksAction", "searchPlaysAction", "page /playlists", "page /playlists/[own id]", "GET /api/now-playing"];

beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  installFetch();
  w = await enrollAll();
  spotify.dayStart = DAY0;
  // The tick lands each user's last 50 plays and, one user a tick, their library.
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  const { liveTickDeps } = await import("@/lib/sync/tick-deps");
  const { runTick, PHASE3_TICK } = await import("@/lib/sync/tick");
  for (let i = 0; i < 14; i++) {
    vi.setSystemTime(DAY0 + 22 * 3_600_000 + i * 60_000);
    const afters: Promise<unknown>[] = [];
    const deps = { ...liveTickDeps(async () => {}), after: (x: Promise<unknown>) => void afters.push(x), budgetMode: async () => "normal" as const, config: { ...PHASE3_TICK, signups: "invite" as const } };
    await runTick(deps, `Bearer ${process.env.CRON_SECRET}`);
    await Promise.allSettled(afters);
  }
  vi.useRealTimers();
  spotify.forcePlaying = true;
}, 120_000);

describe("scenario 3: every gated read, as each of six users, carries only that user's data", () => {
  it("each read answers each user with their own marker and no other's", async () => {
    const leaks: string[] = [];
    const missing: string[] = [];
    for (const p of PEOPLE) {
      for (const [name, read] of Object.entries(READS)) {
        const text = outcomeText(await as(p, name, read(p)));
        for (const m of foreign(p, text)) leaks.push(`${p} ${name}: ${m}`);
        if (OWN.includes(name) && !text.includes(markerOf(p))) missing.push(`${p} ${name}: ${text.slice(0, 160)}`);
      }
    }
    expect(leaks).toEqual([]);
    expect(missing).toEqual([]);
  });

  it("the search bodies name their user, are private and no-store, and their ETags carry the uid", async () => {
    for (const p of PEOPLE) {
      for (const r of ["library", "history"]) {
        const o = await run(w.browsers[p], async () => (await searchRoute(r)).GET(request(`/api/search/${r}`)));
        expect(o.kind).toBe("response");
        if (o.kind !== "response") continue;
        expect(o.status).toBe(200);
        expect((JSON.parse(o.text) as { u: string }).u).toBe(w.uid[p]);
        expect(o.headers.get("etag")).toContain(w.uid[p]);
        expect(o.headers.get("cache-control")).toMatch(/private/);
        expect(o.headers.get("cache-control")).toMatch(/no-store/);
      }
    }
  });

  it("each user sending every other user's ETag gets a 200 with their own body, never a 304", async () => {
    const etags: Record<string, Record<Person, string>> = { library: {} as Record<Person, string>, history: {} as Record<Person, string> };
    for (const p of PEOPLE) {
      for (const r of ["library", "history"] as const) {
        const o = await run(w.browsers[p], async () => (await searchRoute(r)).GET(request(`/api/search/${r}`)));
        if (o.kind === "response") etags[r][p] = o.headers.get("etag") ?? "";
      }
    }
    const bad: string[] = [];
    for (const p of PEOPLE) {
      for (const q of PEOPLE.filter((x) => x !== p)) {
        for (const r of ["library", "history"] as const) {
          const o = await run(w.browsers[p], async () => (await searchRoute(r)).GET(request(`/api/search/${r}`, { headers: { "if-none-match": etags[r][q] } })));
          if (o.kind !== "response" || o.status !== 200 || foreign(p, o.text).length || !o.text.includes(markerOf(p))) bad.push(`${p} with ${q}'s ${r} ETag: ${outcomeText(o).slice(0, 120)}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it("another user's playlist id answers the caller's own data or nothing, never the owner's", async () => {
    const bad: string[] = [];
    for (const p of PEOPLE) {
      for (const q of PEOPLE.filter((x) => x !== p)) {
        const o = await run(w.browsers[p], async () => (await import("@/app/(app)/playlists/[id]/page")).default({ params: Promise.resolve({ id: plId(q) }) }));
        const t = outcomeText(o);
        if (t.includes(markerOf(q))) bad.push(`${p} opening ${q}'s playlist: ${t.slice(0, 160)}`);
        // Lane 71728: the route exports POST only, on production 2bc26885 too, so the GET call threw
        // "not a function" and this half checked nothing. POST it, and count anything but a reply.
        const tr = await run(w.browsers[p], async () => (await import("@/app/api/playlists/[id]/tracks/route")).POST(request(`/api/playlists/${plId(q)}/tracks`, { method: "POST", headers: pageUserHeader(process.env.OWNER_UID as string), body: "{}" }), { params: Promise.resolve({ id: plId(q) }) }));
        if (tr.kind !== "response") bad.push(`${p} POST tracks of ${q}'s playlist did not reply: ${outcomeText(tr).slice(0, 160)}`);
        if (outcomeText(tr).includes(markerOf(q))) bad.push(`${p} POST tracks of ${q}'s playlist: ${outcomeText(tr).slice(0, 160)}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("/usage is Rem's alone, and shows no friend's song names or playlist ids", async () => {
    for (const p of PEOPLE.filter((x) => x !== "REM")) expect((await run(w.browsers[p], async () => (await import("@/app/(app)/usage/page")).default())).kind).toBe("notFound");
    const o = await run(w.browsers.REM, async () => (await import("@/app/(app)/usage/page")).default());
    expect(o.kind).toBe("value");
    const t = outcomeText(o);
    const friendIds = PEOPLE.filter((x) => x !== "REM").flatMap((q) => [markerOf(q), plId(q), `${q.toLowerCase()}-t`]);
    expect(friendIds.filter((s) => t.includes(s))).toEqual([]);
  });

  it("every userCache entry is keyed and called with one uid, and no two users share a store epoch", () => {
    const keys = __cache.keys();
    expect(keys.length).toBeGreaterThan(0);
    const epochs = new Map<string, string>();
    const bad: string[] = [];
    const uids = new Set(Object.values(w.uid));
    for (const k of keys) {
      // Lane 71728: `[^]` for the dotAll flag's `.`, which converge/final's ES2017 target refuses in its test typecheck.
      const m = /-u,([^,]+),([a-z2-7]{12}),([^,]*),[^]*-(\[[^]*\])$/.exec(k) ?? /-u,([^,]+),([a-z2-7]{12}),([^,-]*)[^]*?-(\[[^]*\])$/.exec(k);
      if (!m) {
        bad.push(`unparsed key …${k.slice(-120)}`);
        continue;
      }
      const [, , uid, epoch, args] = m;
      if (!uids.has(uid)) bad.push(`key for unknown uid ${uid}`);
      if (JSON.parse(args)[0] !== uid) bad.push(`key uid ${uid} called with ${JSON.parse(args)[0]}`);
      if (epochs.has(epoch) && epochs.get(epoch) !== uid) bad.push(`epoch ${epoch} shared by ${uid} and ${epochs.get(epoch)}`);
      epochs.set(epoch, uid);
    }
    expect(bad).toEqual([]);
  });

  it("browser storage: every name is distinct per user, and sign-out's clear removes all six users' entries", () => {
    const names = PEOPLE.flatMap((p) => USER_DATA_NAMES.map((n) => userStorageName(w.uid[p], n)));
    expect(new Set(names).size).toBe(PEOPLE.length * USER_DATA_NAMES.length);
    const m = new Map<string, string>(names.map((n) => [n, "x"]));
    m.set("lb-perf", "1");
    const store = { get length() { return m.size; }, key: (i: number) => [...m.keys()][i] ?? null, removeItem: (k: string) => void m.delete(k) };
    clearUserStorage([store]);
    expect([...m.keys()]).toEqual(["lb-perf"]);
  });
});
