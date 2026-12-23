// Lane 70191 (findings 70169-1, 70169-2, 70169-3, from lane 70169's audit): two hand-run scripts
// carry copies of db.ts's SQL and say they match it. scripts/test-playlist-sync.mjs: "it MUST MATCH
// db.ts"; scripts/bench-reads.mjs `search`: the history body is "built exactly as db.ts builds
// them". Each copy is sliced out of its script at run time and run beside db.ts on the same planted
// throwaway store file, so the copy drifting from db.ts fails here.
//
//   70169-1 a repeated playlist id: db.ts keeps the first copy; the old copy inserted both and the
//           batch aborted on playlists.id.
//   70169-2 a purge pass that flips a stored verdict: db.ts's recomputeOrphanFlags bumps write_seq a
//           second time when rows changed; the old copy ran the bare UPDATE.
//   70169-3 the bench's history body: db.ts drops skipped plays (NOT_SKIPPED) and marks a backfill
//           play with a fourth tuple slot (catalog); the old copy did neither.
//
// Controls: the script's own tier-3a shape (a purge whose pass flips nothing) and one plain listened
// play, where the old copies already agreed with db.ts.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Client } from "@libsql/client";
import { ownerStore } from "./owner-store";
import { rawClient, resetStore } from "./adversarial/helpers";

const store = ownerStore();
const repo = path.resolve(__dirname, "..");

// ── scripts/test-playlist-sync.mjs ──────────────────────────────────────────────────────────

type CopyFn = (client: Client, rows: unknown[], meId: string) => Promise<unknown>;
// Remove this file's temp dirs after its tests (finding 71003-1).
const made: string[] = [];
afterAll(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

async function loadPlaylistCopy(): Promise<CopyFn> {
  const src = fs.readFileSync(path.join(repo, "scripts/test-playlist-sync.mjs"), "utf8");
  const start = src.indexOf("// ── MUST MATCH src/lib/db.ts");
  const end = src.indexOf("// ── harness");
  if (start < 0 || end < 0) throw new Error("test-playlist-sync.mjs: copy section markers not found");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "l70191-"));
  made.push(dir);
  const file = path.join(dir, "copy.mjs");
  fs.writeFileSync(
    file,
    `import { diffPlaylistList } from ${JSON.stringify(path.join(repo, "src/lib/store-diff.ts"))};\n` +
      `${src.slice(start, end)}\nexport { storePlaylists };\n`,
  );
  return ((await import(/* @vite-ignore */ file)) as { storePlaylists: CopyFn }).storePlaylists;
}

const pl = (id: string, name = `List ${id}`) => ({ id, name, ownerId: "me", image: null, trackCount: 1 });

/** p1 and p2 each hold t1; one play of t2 from `playFrom` stored with verdict `flag`;
 *  write_seq 5, library_seq 3. */
async function plantLibrary(c: Client, playFrom: string, flag: number) {
  await resetStore();
  await c.batch(
    [
      "INSERT INTO tracks (id, name, artist, uri) VALUES ('t1', 'Song A', 'Artist A', 'spotify:track:t1')",
      "INSERT INTO tracks (id, name, artist, uri) VALUES ('t2', 'Song B', 'Artist B', 'spotify:track:t2')",
      "INSERT INTO playlists (id, name, owner_id, image, track_count, position) VALUES ('p1', 'List p1', 'me', NULL, 1, 0)",
      "INSERT INTO playlists (id, name, owner_id, image, track_count, position) VALUES ('p2', 'List p2', 'me', NULL, 1, 1)",
      "INSERT INTO playlist_tracks (playlist_id, position, track_id) VALUES ('p1', 0, 't1')",
      "INSERT INTO playlist_tracks (playlist_id, position, track_id) VALUES ('p2', 0, 't1')",
      {
        sql: `INSERT INTO plays (track_id, played_at, context_type, context_uri, ctx_orphan)
              VALUES ('t2', '2026-08-07T12:15:00Z', 'playlist', ?, ?)`,
        args: [`spotify:playlist:${playFrom}`, flag],
      },
      "INSERT INTO meta (key, value) VALUES ('write_seq', '5') ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      "INSERT INTO meta (key, value) VALUES ('library_seq', '3') ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ],
    "write",
  );
}

async function libraryOutcome(c: Client, run: () => Promise<unknown>) {
  let err = "";
  await run().catch((e) => (err = String(e).slice(0, 80)));
  const q = async (sql: string) => (await c.execute(sql)).rows.map((r) => ({ ...r }));
  return {
    threw: err !== "",
    playlists: (await q("SELECT id, name FROM playlists ORDER BY position")).map((r) => `${r.id}:${r.name}`),
    ctx_orphan: (await q("SELECT ctx_orphan AS f FROM plays"))[0]?.f ?? null,
    write_seq: (await q("SELECT value FROM meta WHERE key = 'write_seq'"))[0]?.value ?? null,
    library_seq: (await q("SELECT value FROM meta WHERE key = 'library_seq'"))[0]?.value ?? null,
  };
}

let copy: CopyFn;
async function bothLibrary(playFrom: string, flag: number, incoming: ReturnType<typeof pl>[]) {
  const c = await rawClient();
  await plantLibrary(c, playFrom, flag);
  const db = await libraryOutcome(c, () => store.storePlaylists(incoming, "me"));
  await plantLibrary(c, playFrom, flag);
  const cp = await libraryOutcome(c, () => copy(c, incoming, "me"));
  console.log(`[70191] db.ts=${JSON.stringify(db)}\n[70191] copy =${JSON.stringify(cp)}`);
  return { db, cp };
}

describe("test-playlist-sync.mjs's storePlaylists copy against db.ts", () => {
  // 70475-18: load the copy once under its own timeout instead of inside each case (11-375 ms per load alone, load 45-94, lane 70579).
  beforeAll(async () => {
    copy = await loadPlaylistCopy();
  }, 120_000);
  // 70475-18: the first run is the file's first store open, 582-6,688 ms alone at load 45-94 (lane 70579).
  beforeEach(resetStore, 60_000);

  it("70169-1 a repeated playlist id: the copy keeps the first, as db.ts does", async () => {
    const { db, cp } = await bothLibrary("p1", 0, [pl("p1"), pl("p2"), pl("p2", "Later copy"), pl("p3")]);
    expect(db.threw).toBe(false);
    expect(db.playlists).toEqual(["p1:List p1", "p2:List p2", "p3:List p3"]);
    expect(cp).toEqual(db);
  });

  it("70169-2 a purge pass that flips a stored verdict: the copy bumps write_seq again, as db.ts does", async () => {
    // The play is from p2, stored orphan (t2 is not in p2). p2 leaves the list, the purge drops its
    // rows, so the verdict becomes 0 (an uncached playlist reads non-orphan) and the pass writes it.
    const { db, cp } = await bothLibrary("p2", 1, [pl("p1")]);
    expect(db.ctx_orphan).toBe(0);
    expect(db.write_seq).toBe("7");
    expect(cp).toEqual(db);
  });

  it("control: the script's tier-3a shape (the pass flips nothing) moves write_seq once in both", async () => {
    const { db, cp } = await bothLibrary("p1", 0, [pl("p1")]);
    expect(db.write_seq).toBe("6");
    expect(cp).toEqual(db);
  });
});

// ── scripts/bench-reads.mjs `search` ────────────────────────────────────────────────────────

const benchSrc = () => fs.readFileSync(path.join(repo, "scripts/bench-reads.mjs"), "utf8");

function benchSourceExpr(src: string) {
  const se = src.match(/const sourceExpr = \(p, c\) =>\s*`([\s\S]*?)`;/);
  if (!se) throw new Error("bench-reads.mjs: sourceExpr not found");
  return new Function("p", "c", "return `" + se[1] + "`;") as (p: string, c: string) => string;
}

function benchHistIndexSql(src: string): string {
  const hi = src.match(/const HIST_INDEX = `([\s\S]*?)`;/);
  if (!hi) throw new Error("bench-reads.mjs: HIST_INDEX not found");
  return (new Function("sourceExpr", "return `" + hi[1] + "`;") as (f: unknown) => string)(benchSourceExpr(src));
}

/** The bench's `const plays = hist.map(...)` block, run over `hist` with its own interner shape. */
function benchPlays(src: string, hist: Record<string, unknown>[]) {
  const m = src.match(/const plays = hist\.map\(([\s\S]*?)\n {2}\}\);/);
  if (!m) throw new Error("bench-reads.mjs: the history plays map not found");
  const interner = () => {
    const values: string[] = [];
    const seen = new Map<string, number>();
    return {
      values,
      put(v: unknown) {
        if (v == null || v === "") return -1;
        const s = String(v);
        const at = seen.get(s);
        if (at !== undefined) return at;
        seen.set(s, values.length);
        return values.push(s) - 1;
      },
    };
  };
  const key = (r: Record<string, unknown>) => `${String(r.artist).toLowerCase()}\n${String(r.name).toLowerCase()}`;
  const hi = { images: interner(), albums: interner(), sources: interner() };
  const histTracks: unknown[][] = [];
  const run = new Function("hist", "key", "hi", "histAt", "histTracks", `return hist.map(${m[1]}\n  });`);
  const plays = run(hist, key, hi, new Map(), histTracks) as number[][];
  return { tracks: histTracks as [string][], plays };
}

async function plantPlays(rows: { id: string; at: string; skipped: number | null; ctx: string | null }[]) {
  const c = await rawClient();
  await resetStore();
  await c.batch(
    [
      "INSERT INTO tracks (id, name, artist, uri, duration_ms) VALUES ('a', 'Only Skipped', 'Artist A', 'spotify:track:a', 200000)",
      "INSERT INTO tracks (id, name, artist, uri, duration_ms) VALUES ('b', 'Listened', 'Artist B', 'spotify:track:b', 200000)",
      ...rows.map((r) => ({
        sql: "INSERT INTO plays (track_id, played_at, context_type, skipped, ctx_orphan) VALUES (?, ?, ?, ?, 0)",
        args: [r.id, r.at, r.ctx, r.skipped],
      })),
    ],
    "write",
  );
  return c;
}

/** Each play as `name@minute` plus `:catalog` when it carries the fourth slot, sorted. */
async function bothHistory(rows: Parameters<typeof plantPlays>[0]) {
  const c = await plantPlays(rows);
  const idx = await store.getHistoryIndex(null);
  const label = (tracks: [string, ...unknown[]][], p: number[]) =>
    `${tracks[p[0]][0]}@${p[1]}${p[3] === 1 ? ":catalog" : ""}${p.length > 4 ? ":extra" : ""}`;
  const db = idx.plays.map((p) => label(idx.tracks, p as number[])).sort();
  const src = benchSrc();
  const hist = (await c.execute(benchHistIndexSql(src))).rows.map((r) => ({ ...r }));
  const bench = benchPlays(src, hist);
  const copy = bench.plays.map((p) => label(bench.tracks, p)).sort();
  console.log(`[70191] db.ts plays=${JSON.stringify(db)}\n[70191] bench plays=${JSON.stringify(copy)}`);
  return { db, copy };
}

describe("bench-reads.mjs's history body against db.ts readHistoryIndex", () => {
  beforeEach(resetStore);

  it("70169-3 a skipped play: the bench's body drops it, as db.ts's does", async () => {
    const { db, copy } = await bothHistory([
      { id: "a", at: "2026-07-12T10:00:00.000Z", skipped: 1, ctx: null },
      { id: "b", at: "2026-07-12T10:04:00.000Z", skipped: 0, ctx: null },
    ]);
    expect(db).toHaveLength(1);
    expect(copy).toEqual(db);
  });

  it("70169-3 a backfill play: the bench's body marks it catalog, as db.ts's does", async () => {
    const { db, copy } = await bothHistory([
      { id: "b", at: "2026-05-30T00:00:00.000Z", skipped: 0, ctx: "backfill" },
      { id: "b", at: "2026-07-12T10:04:00.000Z", skipped: 0, ctx: null },
    ]);
    expect(db.filter((s) => s.endsWith(":catalog"))).toHaveLength(1);
    expect(copy).toEqual(db);
  });

  it("control: one listened play, null skipped, agrees", async () => {
    const { db, copy } = await bothHistory([{ id: "b", at: "2026-07-12T10:04:00.000Z", skipped: null, ctx: null }]);
    expect(db).toHaveLength(1);
    expect(copy).toEqual(db);
  });
});
