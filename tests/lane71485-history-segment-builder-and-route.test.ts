// Lane 71485 (P3b, docs/multi-user/PLAN.md §9.1; lane 71479's PLAN_LANES.md "71485 P3b" and its Shared definitions
// "P3"): the segment builder behind userCache ("history-segment") and its route GET /api/search/h/<segment>.
//
// Known answers from fixture F1 (tests/fixtures/history-f1.ts and history-f1-segments.ts) on the throwaway store
// (tests/setup.ts): each segment's body equals PLAN_LANES.md's table byte for byte once `v`, `u`, `seg` and `n` are
// removed (239, 216 and 121 bytes), `n` equals the manifest's, and each month's resolved plays equal that month's
// slice of readHistoryIndex() (PLAN §13.1's exit check). Codex review items for this lane (the director's
// CODEX_REVIEW_0835.md): 9 (a write between the version's choice and the body's read never caches the newer rows
// under the older key), 10 (the route's answers for a stale epoch, another shape, a missing segment, unreadable
// metadata and a malformed request), 13 (per-segment play facts, then metadata after the global merge, and the tie
// rule) and 16 (the stored Data Cache item, measured as Next 16.2.6 measures it, apart from the raw response).
//
// Stubbed: next/cache with the faithful stub (Next 16.2.6's keying, so the cache key is observable), next/server's
// after (the ledger rows it defers are dropped), the route's gate. Real: db.ts and user-cache.ts against the file.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// A recorder on the store client (as lane 71483's test wraps it): the SQL and mode of each execute and batch.
let recording: { sql: string; args: unknown; mode?: string }[] | null = null;
vi.mock("@libsql/client", async (orig) => {
  const real = (await orig()) as typeof import("@libsql/client");
  return {
    ...real,
    createClient: (cfg: Parameters<typeof real.createClient>[0]) => {
      const c = real.createClient(cfg);
      const batch = c.batch.bind(c);
      const execute = c.execute.bind(c);
      const rec = (s: unknown, mode?: string) =>
        typeof s === "string"
          ? { sql: s, args: [], mode }
          : { sql: String((s as { sql: string }).sql), args: (s as { args?: unknown }).args ?? [], mode };
      c.execute = ((stmt: Parameters<typeof execute>[0], args?: unknown) => {
        recording?.push(rec(stmt));
        return (execute as (a: unknown, b?: unknown) => ReturnType<typeof execute>)(stmt, args);
      }) as typeof c.execute;
      c.batch = (async (stmts: Parameters<typeof batch>[0], mode?: Parameters<typeof batch>[1]) => {
        for (const s of stmts) recording?.push(rec(s, String(mode)));
        return batch(stmts, mode);
      }) as typeof c.batch;
      return c;
    },
  };
});
vi.mock("next/cache", async () => await import("./stubs/next-cache-faithful"));
vi.mock("next/server", async (orig) => ({ ...((await orig()) as object), after: () => {} }));
const gate = vi.hoisted(() => ({ refuse: false }));
vi.mock("@/lib/require-user", () => ({
  requireRouteUser: async () =>
    gate.refuse ? new Response(null, { status: 401 }) : { uid: process.env.OWNER_UID as string, admin: false },
}));

import { createClient } from "@libsql/client";
import { __cache } from "./stubs/next-cache-faithful";
import type { HistoryIndex, PlayRecord } from "@/lib/db";
import { mergeSegments, segmentOfMinute, type HistorySegment } from "@/lib/history-segments";
import type { HistoryPayload } from "@/lib/history-days";
import { HISTORY_SEGMENT_SHAPE } from "@/lib/search-shape";
import { ownerStore, ownerUid } from "./owner-store";
import { rawClient, resetStore } from "./adversarial/helpers";
import { F1_PLAYS, f1CatalogSql, f1Record } from "./fixtures/history-f1";
import { F1_SEGMENT_BODIES, F1_SEGMENT_N, type F1Segment } from "./fixtures/history-f1-segments";

const store = ownerStore();
const SEGS: F1Segment[] = ["2026-10", "2026-11", "catalog"];

async function sql(text: string, args: (string | number | null)[] = []) {
  return (await (await rawClient()).execute({ sql: text, args })).rows;
}

/** k1 by raw SQL (as backfill-scan.mjs wrote it), then p1..p7 one recordPlays call each (lane 71483's order). */
async function f1(): Promise<void> {
  await resetStore();
  await (await rawClient()).batch(f1CatalogSql(), "write");
  for (const p of F1_PLAYS) await store.recordPlays([f1Record(p.label)]);
}

const rec = (id: string, name: string, artist: string, playedAt: string, extra: Partial<PlayRecord> = {}): PlayRecord => ({
  trackId: id,
  name,
  artist,
  uri: `spotify:track:${id}`,
  album: null,
  albumImage: null,
  durationMs: 180000,
  playedAt,
  contextType: null,
  contextUri: null,
  ...extra,
});

async function versionOf(seg: string): Promise<{ epoch: string; v: number; n: number }> {
  const m = await store.getHistoryManifest();
  const row = m.segments.find(([s]) => s === seg);
  if (!row) throw new Error(`no manifest row for ${seg}`);
  return { epoch: m.epoch, v: row[1], n: row[2] };
}

async function segment(seg: string): Promise<HistorySegment> {
  const { v } = await versionOf(seg);
  const body = await store.getHistorySegment(seg, v);
  if (!body) throw new Error(`no body for ${seg}`);
  return body;
}

/** The body without v, u, seg, n, serialized as the route serializes it. */
function strip(b: HistorySegment): string {
  const rest: Partial<HistorySegment> = { ...b };
  for (const k of ["v", "u", "seg", "n"] as const) delete rest[k];
  return JSON.stringify(rest);
}

/** One play's facts (Codex item 13: the facts a segment can know on its own): [identity, minute, source], the
 *  identity as both builders key it, lower(artist) + lower(name). The display names and the metadata are each
 *  identity's newest play's, which only the global merge can know; `resolved` compares those after the merge. */
type Fact = [string, number, string | null];
const ident = (tr: readonly unknown[]) => `${String(tr[1]).toLowerCase()}\n${String(tr[0]).toLowerCase()}`;
const segFacts = (b: HistorySegment): Fact[] =>
  b.plays.map(([t, m, s]) => [ident(b.tracks[t]), m, s >= 0 ? b.sources[s] : null]);
const singleFacts = (h: HistoryIndex, keep: (minute: number, catalog: boolean) => boolean): Fact[] =>
  h.plays
    .filter(([, m, , c]) => keep(m, c === 1))
    .map(([t, m, s]) => [ident(h.tracks[t]), m, s >= 0 ? h.sources[s] : null]);
const names = (b: HistorySegment): string[] => b.plays.map(([t]) => b.tracks[t][0]);

/** Every play resolved with its track's metadata: [name, artist, image, album, duration, minute, source, catalog]. */
function resolved(h: HistoryIndex | HistoryPayload): unknown[][] {
  return h.plays.map(([t, m, s, c]) => {
    const tr = h.tracks[t];
    return [tr[0], tr[1], tr[2] >= 0 ? h.images[tr[2]] : null, tr[3] >= 0 ? h.albums[tr[3]] : null, tr[4], m, s >= 0 ? h.sources[s] : null, c === 1 ? 1 : 0];
  });
}

async function route(seg: string, query: string): Promise<Response> {
  const { GET } = await import("@/app/api/search/h/[segment]/route");
  return GET(new Request(`http://127.0.0.1:3000/api/search/h/${seg}${query}`), { params: Promise.resolve({ segment: seg }) });
}

/** A new instance's view: the open (and the epoch it read) is re-read on the next statement (lane 70217's helper). */
function forgetOpens(): void {
  (globalThis as unknown as { __lbOpened?: Map<string, unknown> }).__lbOpened?.clear();
}

/** The stored Data Cache item's size as Next 16.2.6 measures it: unstable-cache.js:18-30 stores
 *  `{kind: "FETCH", data: {headers: {}, body: JSON.stringify(result), status: 200, url: ""}, revalidate}` and
 *  incremental-cache/index.js:472-473 refuses an item whose `JSON.stringify(data).length` is over 2 * 1024 * 1024.
 *  `result` is userCache's stamped value `{o: uid, v: body}` (user-cache.ts). */
function cacheItemSize(uid: string, body: unknown, revalidate = 86_400): number {
  const result = { o: uid, v: body };
  return JSON.stringify({ kind: "FETCH", data: { headers: {}, body: JSON.stringify(result), status: 200, url: "" }, revalidate }).length;
}

beforeAll(async () => {
  await f1();
  // The route module's cold transform, outside the first case's timeout (absent at the branch point: each route
  // case then fails on its own import).
  await import("@/app/api/search/h/[segment]/route").catch(() => null);
}, 60_000);
// resetStore keeps store_epoch and drops the seg_seq rows, so the next case's versions start over under the same
// epoch: a restore without a new epoch, which production never does (a restore writes one). Each case starts with
// an empty cache, or it would meet the last case's bodies (seen on the first full-file run).
beforeEach(() => {
  __cache.clear();
});
afterAll(() => {
  recording = null;
});

describe("the segment bodies on F1 (PLAN_LANES 71485 known answers)", () => {
  it("each body equals F1's table byte for byte without v, u, seg, n (239, 216, 121 bytes), n is the manifest's, v is <epoch>.<version>", async () => {
    await f1();
    __cache.clear();
    const m = await store.getHistoryManifest();
    for (const seg of SEGS) {
      const row = m.segments.find(([s]) => s === seg)!;
      expect(row, seg).toBeDefined();
      const body = (await store.getHistorySegment(seg, row[1]))!;
      expect(strip(body), seg).toBe(F1_SEGMENT_BODIES[seg]);
      expect(Buffer.byteLength(strip(body)), seg).toBe({ "2026-10": 239, "2026-11": 216, catalog: 121 }[seg]);
      expect(body.n, seg).toBe(row[2]);
      expect(body.n, seg).toBe(F1_SEGMENT_N[seg]);
      expect(body.v, seg).toBe(`${m.epoch}.${row[1]}`);
      expect(body.u, seg).toBe(ownerUid());
      expect(body.seg, seg).toBe(seg);
      // The uncached builder answers the same body.
      expect(await store.readHistorySegment(seg)).toEqual(body);
    }
  });

  it("each month's plays equal that month's slice of readHistoryIndex(), and the catalog's its catalog plays (PLAN §13.1)", async () => {
    await f1();
    const single = await store.getHistoryIndex(null);
    for (const seg of SEGS) {
      const body = await segment(seg);
      const want =
        seg === "catalog"
          ? singleFacts(single, (_m, c) => c)
          : singleFacts(single, (m, c) => !c && segmentOfMinute(m) === seg);
      expect(segFacts(body), seg).toEqual(want);
    }
    // The metadata after the deterministic global merge equals the single body's (Codex item 13).
    const merged = mergeSegments(await Promise.all(SEGS.map(segment)));
    expect(resolved(merged)).toEqual(resolved(single));
  });

  it("a miss reads epoch, version and rows in one read batch, the month through idx_plays_played_at", async () => {
    await f1();
    __cache.clear();
    const { v } = await versionOf("2026-11");
    recording = [];
    await store.getHistorySegment("2026-11", v);
    const seen = recording;
    recording = null;
    const rows = seen.filter((s) => /FROM plays p JOIN tracks/.test(s.sql));
    expect(rows).toHaveLength(1);
    expect(rows[0].mode).toBe("read");
    // The meta read rides the same batch (one snapshot): the statement right before the rows.
    const at = seen.indexOf(rows[0]);
    expect(seen[at - 1].sql).toMatch(/FROM meta/);
    expect(seen[at - 1].mode).toBe("read");
    // On its own client, closed after: an EXPLAIN left unfinalized on the shared raw client holds the file's read
    // lock, and the next write gets SQLITE_BUSY (seen on the first run).
    const ex = createClient({ url: process.env.TURSO_DATABASE_URL as string });
    try {
      const plan = await ex.execute({ sql: `EXPLAIN QUERY PLAN ${rows[0].sql}`, args: rows[0].args as (string | number)[] });
      expect(plan.rows.map((r) => String(r.detail)).join(" | ")).toMatch(/idx_plays_played_at/);
    } finally {
      ex.close();
    }
  });
});

describe("month bounds and timestamp forms (mutation (a))", () => {
  it("a play at exactly 2026-11-01T00:00:00.000Z is in 2026-11 only; a stamp without milliseconds sorts by its month", async () => {
    await resetStore();
    await store.recordPlays([rec("tY", "Song Y", "Artist 8", "2026-10-31T23:55:00Z")]);
    await store.recordPlays([rec("tZ", "Song Z", "Artist 9", "2026-11-01T00:00:00.000Z")]);
    const oct = await segment("2026-10");
    const nov = await segment("2026-11");
    expect(names(oct)).toEqual(["Song Y"]);
    expect(names(nov)).toEqual(["Song Z"]);
    expect([oct.n, nov.n]).toEqual([1, 1]);
  });
});

describe("Codex item 13: identity across months, and the tie rule", () => {
  it("per-segment play facts match the single body's slice; after the merge each identity carries its newest play's metadata", async () => {
    await resetStore();
    await store.recordPlays([
      rec("tA9", "Song A", "Artist 1", "2026-10-10T10:00:00.000Z", { album: "Album X", albumImage: "https://i.scdn.co/image/a", durationMs: 200000 }),
    ]);
    // The same song under another Spotify id, with other art, album and length, a month later.
    await store.recordPlays([
      rec("tA2", "song a", "ARTIST 1", "2026-11-10T10:00:00.000Z", { album: "Album Z", albumImage: "https://i.scdn.co/image/z", durationMs: 210000 }),
    ]);
    const single = await store.getHistoryIndex(null);
    const oct = await segment("2026-10");
    const nov = await segment("2026-11");
    // Each segment interns on its own: October's row keeps October's art.
    expect(oct.images).toEqual(["https://i.scdn.co/image/a"]);
    expect(nov.images).toEqual(["https://i.scdn.co/image/z"]);
    for (const [seg, b] of [["2026-10", oct], ["2026-11", nov]] as const) {
      expect(segFacts(b), seg).toEqual(singleFacts(single, (m, c) => !c && segmentOfMinute(m) === seg));
    }
    expect(resolved(mergeSegments([oct, nov]))).toEqual(resolved(single));
  });

  it("equal played_at in one month: newest id first, the single body's order; a catalog play at the same minute merges after the month's", async () => {
    await resetStore();
    const c = await rawClient();
    const T = "2026-11-20T08:00:00.000Z";
    await c.batch(
      [
        ...f1CatalogSql().slice(0, 1),
        { sql: "INSERT INTO tracks (id, name, artist, uri, duration_ms) VALUES ('tA', 'Song A', 'Artist 1', 'u:a', 200000), ('tB', 'Song B', 'Artist 2', 'u:b', 180000)", args: [] },
        // An older build's rows: verdicts pending (NULL), so both are shown.
        { sql: "INSERT INTO plays (track_id, played_at) VALUES ('tA', ?)", args: [T] },
        { sql: "INSERT INTO plays (track_id, played_at) VALUES ('tB', ?)", args: [T] },
        { sql: "INSERT INTO plays (track_id, played_at, context_type, ctx_orphan) VALUES ('tK', ?, 'backfill', 0)", args: [T] },
      ],
      "write",
    );
    const nov = await segment("2026-11");
    const cat = await segment("catalog");
    expect(names(nov)).toEqual(["Song B", "Song A"]);
    const single = await store.getHistoryIndex(null);
    expect(segFacts(nov)).toEqual(singleFacts(single, (_m, cat1) => !cat1));
    // The documented difference: the merge puts a month's plays before the catalog's at an equal minute, whatever
    // their ids; the single body (played_at DESC alone) may put the catalog row first.
    expect(resolved(mergeSegments([cat, nov])).map((r) => r[0])).toEqual(["Song B", "Song A", "Song K"]);
    expect(resolved(single).map((r) => r[0]).sort()).toEqual(["Song A", "Song B", "Song K"]);
  });
});

describe("the cache key and Codex item 9 (one snapshot per key)", () => {
  it("the key names the user, the epoch, the segment, the version and the shape; a bump moves it", async () => {
    await f1();
    __cache.clear();
    const { epoch, v } = await versionOf("2026-11");
    await store.getHistorySegment("2026-11", v);
    const keys = __cache.keys().filter((k) => k.includes("u,history-segment,"));
    expect(keys).toHaveLength(1);
    expect(keys[0]).toContain(`u,history-segment,${ownerUid()},${epoch},${HISTORY_SEGMENT_SHAPE}-`);
    expect(keys[0]).toContain(`"2026-11",${v},"${HISTORY_SEGMENT_SHAPE}"]`);
    await store.recordPlays([rec("tN", "Song N", "Artist 5", "2026-11-25T09:00:00.000Z")]);
    const after = await versionOf("2026-11");
    expect(after.v).toBeGreaterThan(v);
    await store.getHistorySegment("2026-11", after.v);
    const keys2 = __cache.keys().filter((k) => k.includes("u,history-segment,"));
    expect(keys2).toHaveLength(2);
    expect(keys2.some((k) => k.includes(`"2026-11",${after.v},`))).toBe(true);
  });

  it("a write between the version's choice and the body's read: the body names the version it read, and nothing is cached under the older key", async () => {
    await f1();
    __cache.clear();
    const chosen = await versionOf("2026-11");
    // The write lands after the route chose its version and before the builder reads.
    await store.recordPlays([rec("tN", "Song N", "Artist 5", "2026-11-25T09:00:00.000Z")]);
    const now = await versionOf("2026-11");
    expect(now.v).toBeGreaterThan(chosen.v);
    const body = (await store.getHistorySegment("2026-11", chosen.v))!;
    expect(body.v).toBe(`${now.epoch}.${now.v}`);
    expect(body.n).toBe(now.n);
    expect(names(body)).toContain("Song N");
    expect(__cache.keys().filter((k) => k.includes(`"2026-11",${chosen.v},`))).toEqual([]);
    // Asked again under the version it read, it is cached there.
    await store.getHistorySegment("2026-11", now.v);
    expect(__cache.keys().filter((k) => k.includes(`"2026-11",${now.v},`))).toHaveLength(1);
  });

  it("the epoch is in the key: after a restore (new epoch, same version, other rows) a new instance reads fresh; without one the entry serves", async () => {
    await f1();
    __cache.clear();
    const before = await versionOf("2026-11");
    const first = (await store.getHistorySegment("2026-11", before.v))!;
    // Control: rows rewritten behind the version's back, same epoch: the cached body serves.
    await sql("UPDATE tracks SET name = 'Restored A' WHERE id = 'tA'");
    expect(await store.getHistorySegment("2026-11", before.v)).toEqual(first);
    // The restore: a new store_epoch, the same seg_seq version.
    await sql("UPDATE meta SET value = 'restored0001' WHERE key = 'store_epoch'");
    forgetOpens();
    const after = await versionOf("2026-11");
    expect(after.epoch).toBe("restored0001");
    expect(after.v).toBe(before.v);
    const fresh = (await store.getHistorySegment("2026-11", after.v))!;
    expect(fresh.v).toBe(`restored0001.${after.v}`);
    expect(names(fresh)).toContain("Restored A");
    const keys = __cache.keys().filter((k) => k.includes("u,history-segment,"));
    expect(keys.some((k) => k.includes(`,${before.epoch},`))).toBe(true);
    expect(keys.some((k) => k.includes(",restored0001,"))).toBe(true);
    await sql("UPDATE meta SET value = ? WHERE key = 'store_epoch'", [before.epoch]);
    forgetOpens();
  });
});

describe("GET /api/search/h/<segment> (Codex item 10's answers)", () => {
  it("current version: 200, the body, private no-store, no X-Segment-Version", async () => {
    await f1();
    const { epoch, v } = await versionOf("2026-11");
    const res = await route("2026-11", `?v=${epoch}.${v}&s=${HISTORY_SEGMENT_SHAPE}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("x-segment-version")).toBeNull();
    const body = (await res.json()) as HistorySegment;
    expect(strip(body)).toBe(F1_SEGMENT_BODIES["2026-11"]);
    expect(body.v).toBe(`${epoch}.${v}`);
    expect(body.u).toBe(ownerUid());
  });

  it("?v= one version behind, another epoch, or none: the current body with X-Segment-Version", async () => {
    await f1();
    const { epoch, v } = await versionOf("2026-11");
    for (const q of [`?v=${epoch}.${v - 1}&s=s2`, `?v=otherepoch01.${v}&s=s2`, `?s=s2`]) {
      const res = await route("2026-11", q);
      expect(res.status, q).toBe(200);
      expect(res.headers.get("x-segment-version"), q).toBe(`${epoch}.${v}`);
      expect(res.headers.get("cache-control"), q).toBe("private, no-store");
      const body = (await res.json()) as HistorySegment;
      expect(body.v, q).toBe(`${epoch}.${v}`);
      expect(strip(body), q).toBe(F1_SEGMENT_BODIES["2026-11"]);
    }
  });

  it("a bad segment or a malformed query: 400; another shape: 409 naming the server's; a segment with no row: 404", async () => {
    await f1();
    for (const seg of ["2026-13", "2026-1", "abc", "2026-11x", "CATALOG", "..", ""]) {
      const res = await route(seg, "?s=s2");
      expect(res.status, seg).toBe(400);
      expect(res.headers.get("cache-control"), seg).toBe("private, no-store");
    }
    expect((await route("2026-11", "")).status).toBe(400);
    expect((await route("2026-11", "?v=nodot&s=s2")).status).toBe(400);
    expect((await route("2026-11", "?v=a.b&s=s2")).status).toBe(400);
    const other = await route("2026-11", "?s=s0");
    expect(other.status).toBe(409);
    expect(other.headers.get("x-segment-shape")).toBe(HISTORY_SEGMENT_SHAPE);
    const missing = await route("2025-01", "?s=s2");
    expect(missing.status).toBe(404);
    expect(missing.headers.get("cache-control")).toBe("private, no-store");
  });

  it("unreadable segment metadata: 503, private no-store, nothing cached", async () => {
    await f1();
    __cache.clear();
    await sql(`UPDATE meta SET value = '{"v":"x","n":5}' WHERE key = 'seg_seq:2026-11'`);
    const res = await route("2026-11", "?s=s2");
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(__cache.keys().filter((k) => k.includes("u,history-segment,"))).toEqual([]);
  });

  it("an unauthenticated request is refused before any read", async () => {
    gate.refuse = true;
    recording = [];
    try {
      const res = await route("2026-11", "?s=s2");
      expect(res.status).toBe(401);
      expect(recording).toEqual([]);
    } finally {
      recording = null;
      gate.refuse = false;
    }
  });
});

describe("Codex item 16: the stored cache item apart from the raw response", () => {
  it("F1's items: the stamped, double-encoded item is larger than the response body, both far under their caps", async () => {
    await f1();
    for (const seg of SEGS) {
      const body = await segment(seg);
      const raw = Buffer.byteLength(JSON.stringify(body));
      const item = cacheItemSize(ownerUid(), body);
      expect(item, seg).toBeGreaterThan(raw);
      expect(item, seg).toBeLessThan(2 * 1024 * 1024);
      expect(raw, seg).toBeLessThan(4.5 * 1024 * 1024);
    }
  });
});
