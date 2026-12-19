// Lane 71483 (P3a, docs/multi-user/PLAN.md §9.1; lane 71479's PLAN_LANES.md "71483 P3a" and its Shared definitions
// "P3"): each history segment (a UTC month `YYYY-MM`, or `catalog` for every backfill row) has a `meta` row
// `seg_seq:<segment>` = {"v":<version>,"n":<play rows>}, and `meta.seg_seq_through` = the largest plays.id the counts
// include. The count step at the end of recordPlays' write batch (and of the import scripts' tail) adds the rows with
// id > seg_seq_through; every other write that changes a segment's body bumps its `v` (PLAN §9.1's table); the daily
// heal recounts `n`; the manifest is one `meta` read.
//
// Known answers from fixture F1 (tests/fixtures/history-f1.ts) on the real throwaway store (tests/setup.ts). Each bump
// site's case follows PLAN §9.1: "write to an old month, and that month's version moves and no other does".
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

// A recorder on the store client (as tests/lane8596-* wraps it): the SQL each execute and batch sends while
// `recording` is on, and a switch that sends the next write batch twice, as store-fetch's retry does when a batch
// committed and its answer was lost (lane 71482's "re-sent batch").
let recording: string[] | null = null;
let resendNextWrite = false;
vi.mock("@libsql/client", async (orig) => {
  const real = (await orig()) as typeof import("@libsql/client");
  return {
    ...real,
    createClient: (cfg: Parameters<typeof real.createClient>[0]) => {
      const c = real.createClient(cfg);
      const batch = c.batch.bind(c);
      const execute = c.execute.bind(c);
      const sqlOf = (s: unknown) => (typeof s === "string" ? s : String((s as { sql: string }).sql));
      c.execute = ((stmt: Parameters<typeof execute>[0], args?: unknown) => {
        recording?.push(sqlOf(stmt));
        return (execute as (a: unknown, b?: unknown) => ReturnType<typeof execute>)(stmt, args);
      }) as typeof c.execute;
      c.batch = (async (stmts: Parameters<typeof batch>[0], mode?: Parameters<typeof batch>[1]) => {
        for (const s of stmts) recording?.push(sqlOf(s));
        if (mode === "write" && resendNextWrite) {
          resendNextWrite = false;
          await batch(stmts, mode);
        }
        return batch(stmts, mode);
      }) as typeof c.batch;
      return c;
    },
  };
});

import type { PlayRecord } from "@/lib/db";
import type { Track } from "@/lib/spotify/types";
import { ownerStore, ownerUid } from "./owner-store";
import { rawClient, resetStore } from "./adversarial/helpers";
import { runScript, scratch } from "./lane8112-helpers";
import { F1_PLAYS, F1_TRACKS, f1CatalogSql, f1Record, type F1Label } from "./fixtures/history-f1";

const store = ownerStore();
const root = path.resolve(__dirname, "..");
const ALL: F1Label[] = F1_PLAYS.map((p) => p.label);

async function sql(text: string, args: (string | number | null)[] = []) {
  const c = await rawClient();
  return (await c.execute({ sql: text, args })).rows;
}

type Seq = { v: number; n: number };
/** Every seg_seq row, read raw: segment -> {v, n}. */
async function segs(): Promise<Record<string, Seq>> {
  const out: Record<string, Seq> = {};
  for (const r of await sql("SELECT key, value FROM meta WHERE key LIKE 'seg_seq:%' ORDER BY key")) {
    out[String(r.key).slice("seg_seq:".length)] = JSON.parse(String(r.value)) as Seq;
  }
  return out;
}
const counts = (s: Record<string, Seq>) => Object.fromEntries(Object.entries(s).map(([k, x]) => [k, x.n]));
const through = async () => {
  const r = await sql("SELECT value FROM meta WHERE key = 'seg_seq_through'");
  return r[0] ? Number(r[0].value) : null;
};
const maxId = async () => Number((await sql("SELECT MAX(id) AS m FROM plays"))[0].m);

const F1_COUNTS = { "2026-10": 2, "2026-11": 5, catalog: 1 };

/** k1 by raw SQL, as backfill-scan.mjs wrote it in August (before any real play), then `labels` one call each. */
async function f1(labels: F1Label[] = ALL, rec: (l: F1Label) => PlayRecord = f1Record): Promise<void> {
  await resetStore();
  const c = await rawClient();
  await c.batch(f1CatalogSql(), "write");
  for (const l of labels) await store.recordPlays([rec(l)]);
}

/** A segment moved: its v went up; `dn` is how much its n moved. */
function moved(before: Record<string, Seq>, after: Record<string, Seq>, seg: string, dn = 0): void {
  expect(after[seg], seg).toBeDefined();
  expect(after[seg].v, `${seg} v`).toBeGreaterThan(before[seg]?.v ?? 0);
  expect(after[seg].n, `${seg} n`).toBe((before[seg]?.n ?? 0) + dn);
}
/** These segments did not move at all. */
function still(before: Record<string, Seq>, after: Record<string, Seq>, ...seg: string[]): void {
  for (const s of seg) expect(after[s], `${s} moved`).toEqual(before[s]);
}

const asTrack = (id: keyof typeof F1_TRACKS, extra: Partial<Track> = {}): Track => {
  const t = F1_TRACKS[id];
  return {
    id: t.id,
    artist: t.artist,
    title: t.name,
    uri: `spotify:track:${t.id}`,
    album: t.album ?? undefined,
    albumImage: t.albumImage,
    durationMs: t.durationMs ?? undefined,
    ...extra,
  };
};

describe("71483: F1 recorded in order", () => {
  it("the manifest is [2026-11, v, 5], [2026-10, v, 2], [catalog, v, 1] with every v >= 1, from one meta statement", async () => {
    await f1();
    const s = await segs();
    console.log(`71483 F1 in order: ${JSON.stringify(s)} through ${await through()}`);
    expect(counts(s)).toEqual(F1_COUNTS);
    expect(await through()).toBe(await maxId());
    const epoch = String((await sql("SELECT value FROM meta WHERE key = 'store_epoch'"))[0].value);
    recording = [];
    const m = await store.getHistoryManifest();
    const seen = recording;
    recording = null;
    console.log(`71483 manifest ${JSON.stringify(m)}; statements ${JSON.stringify(seen)}`);
    expect(m.epoch).toBe(epoch);
    expect(m.segments.map(([seg, , n]) => [seg, n])).toEqual([
      ["2026-11", 5],
      ["2026-10", 2],
      ["catalog", 1],
    ]);
    for (const [seg, v] of m.segments) expect(v, seg).toBe(s[seg].v);
    for (const [, v] of m.segments) expect(v).toBeGreaterThanOrEqual(1);
    // One statement, and it reads meta only.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatch(/FROM meta/);
    expect(seen[0]).not.toMatch(/plays/);
  });

  it("all seven in one batch, newest first: the same counts", async () => {
    await resetStore();
    const c = await rawClient();
    await c.batch(f1CatalogSql(), "write");
    await store.recordPlays([...ALL].reverse().map(f1Record));
    expect(counts(await segs())).toEqual(F1_COUNTS);
    expect(await through()).toBe(await maxId());
  });
});

describe("71483: a re-sent batch counts nothing twice", () => {
  it("the same plays sent again after they landed (lane 71482's case 3): n unchanged", async () => {
    await resetStore();
    const c = await rawClient();
    await c.batch(f1CatalogSql(), "write");
    await store.recordPlays(["p1", "p2", "p3"].map((l) => f1Record(l as F1Label)));
    await store.recordPlays(["p4", "p5", "p6", "p7"].map((l) => f1Record(l as F1Label)));
    const before = await segs();
    await store.recordPlays(["p4", "p5", "p6", "p7"].map((l) => f1Record(l as F1Label)));
    await store.recordPlays([f1Record("p7")]);
    const after = await segs();
    console.log(`71483 re-sent: before ${JSON.stringify(before)} after ${JSON.stringify(after)}`);
    expect(counts(after)).toEqual(F1_COUNTS);
    expect(after).toEqual(before);
  });

  it("a write batch the store runs twice (store-fetch's re-send of a batch that committed): n unchanged", async () => {
    await f1(["p1", "p2", "p3", "p4", "p5", "p6"]);
    resendNextWrite = true;
    await store.recordPlays([f1Record("p7")]);
    resendNextWrite = false;
    const s = await segs();
    console.log(`71483 batch run twice: ${JSON.stringify(s)}`);
    expect(counts(s)).toEqual(F1_COUNTS);
  });
});

describe("71483: a no-change tick moves nothing", () => {
  it("the same seven plays again: every seg_seq row and seg_seq_through byte-identical", async () => {
    await f1();
    const before = await sql("SELECT key, value FROM meta WHERE key LIKE 'seg_seq%' ORDER BY key");
    await store.recordPlays(ALL.map(f1Record));
    const after = await sql("SELECT key, value FROM meta WHERE key LIKE 'seg_seq%' ORDER BY key");
    expect(before.length).toBe(4);
    expect(after.map((r) => ({ ...r }))).toEqual(before.map((r) => ({ ...r })));
  });
});

describe("71483: bump sites (PLAN §9.1: write to an old month, and that month's version moves and no other does)", () => {
  it("an out-of-order insert of p2 into 2026-10 moves 2026-10's v and n (+1), and 2026-11's v (its re-opened successor p3)", async () => {
    await f1(["p1", "p3", "p4", "p5", "p6", "p7"]);
    const before = await segs();
    await store.recordPlays([f1Record("p2")]);
    const after = await segs();
    console.log(`71483 p2 late: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
    moved(before, after, "2026-10", 1);
    moved(before, after, "2026-11", 0);
    still(before, after, "catalog");
  });

  it("an out-of-order insert of p1 (successor p2, same month) moves 2026-10 only", async () => {
    await f1(["p2", "p3", "p4", "p5", "p6", "p7"]);
    const before = await segs();
    await store.recordPlays([f1Record("p1")]);
    const after = await segs();
    console.log(`71483 p1 late: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
    moved(before, after, "2026-10", 1);
    still(before, after, "2026-11", "catalog");
  });

  it("with p2 played from a playlist, an orphan flip on that playlist moves 2026-10 only (both orphan paths)", async () => {
    const PL = "PL71483";
    await resetStore();
    await store.storePlaylistTracks(PL, [asTrack("tB"), { id: "tX", artist: "Artist X", title: "Song X", uri: "spotify:track:tX", durationMs: 100000 }]);
    const c = await rawClient();
    await c.batch(f1CatalogSql(), "write");
    const fromPl = (l: F1Label): PlayRecord =>
      l === "p2" ? { ...f1Record(l), contextType: "playlist", contextUri: `spotify:playlist:${PL}` } : f1Record(l);
    for (const l of ALL) await store.recordPlays([fromPl(l)]);
    const orphanOfP2 = async () =>
      Number((await sql("SELECT ctx_orphan FROM plays WHERE played_at = ?", [F1_PLAYS[1].playedAt]))[0].ctx_orphan);
    expect(await orphanOfP2()).toBe(0);

    // storePlaylistTracks' in-batch pass (playlistOrphanStmts): tB leaves the playlist, p2 flips to 1.
    const before = await segs();
    await store.storePlaylistTracks(PL, [{ id: "tX", artist: "Artist X", title: "Song X", uri: "spotify:track:tX", durationMs: 100000 }]);
    expect(await orphanOfP2()).toBe(1);
    const mid = await segs();
    console.log(`71483 orphan flip (store): ${JSON.stringify(before)} -> ${JSON.stringify(mid)}`);
    moved(before, mid, "2026-10", 0);
    still(before, mid, "2026-11", "catalog");

    // recomputeOrphanFlags' scoped pass (removeCachedPlaylistTrack; deletePlaylistFromDb until lane 71613
    // deleted it): tX leaves, the cache is empty, the playlist is unverifiable, p2 flips back to 0.
    await store.removeCachedPlaylistTrack(PL, "spotify:track:tX");
    expect(await orphanOfP2()).toBe(0);
    const after = await segs();
    console.log(`71483 orphan flip (remove): ${JSON.stringify(mid)} -> ${JSON.stringify(after)}`);
    moved(mid, after, "2026-10", 0);
    still(mid, after, "2026-11", "catalog");
  });

  it("with p5 played from an album context, that context's name resolving moves 2026-11 only; the same name again moves nothing", async () => {
    const AX = "spotify:album:AX71483";
    await f1(ALL, (l) => (l === "p5" ? { ...f1Record(l), contextType: "album", contextUri: AX } : f1Record(l)));
    const before = await segs();
    await store.recordContexts([{ uri: AX, name: "Album X", type: "album" }]);
    const after = await segs();
    console.log(`71483 context resolves: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
    moved(before, after, "2026-11", 0);
    still(before, after, "2026-10", "catalog");
    await store.recordContexts([{ uri: AX, name: "Album X", type: "album" }]);
    expect(await segs()).toEqual(after);
    await store.recordContexts([{ uri: AX, name: "Album X (renamed)", type: "album" }]);
    const renamed = await segs();
    moved(after, renamed, "2026-11", 0);
    still(after, renamed, "2026-10", "catalog");
  });

  it("tC's duration arriving (Liked Songs) moves 2026-11 only (p5)", async () => {
    await f1();
    const before = await segs();
    await store.storeSavedTracks([asTrack("tC", { durationMs: 200000 })]);
    const after = await segs();
    console.log(`71483 tC duration: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
    expect(Number((await sql("SELECT duration_ms FROM tracks WHERE id = 'tC'"))[0].duration_ms)).toBe(200000);
    moved(before, after, "2026-11", 0);
    still(before, after, "2026-10", "catalog");
  });

  it("tA renamed by a playlist re-page moves both months it was played in, not catalog", async () => {
    await f1();
    const before = await segs();
    await store.storePlaylistTracks("PLR71483", [asTrack("tA", { title: "Song A (Remastered)" })]);
    const after = await segs();
    moved(before, after, "2026-10", 0);
    moved(before, after, "2026-11", 0);
    still(before, after, "catalog");
  });

  it("an import through import-extended-history.mjs into 2026-10 moves 2026-10's v and n (+1) only", async () => {
    await f1(["p2", "p3", "p4", "p5", "p6", "p7"]);
    const before = await segs();
    const file = path.join(scratch, "Streaming_History_Audio_2026_0.json");
    writeFileSync(
      file,
      JSON.stringify([
        {
          ts: F1_PLAYS[0].playedAt.replace(".000Z", "Z"),
          ms_played: 200_000,
          master_metadata_track_name: "Song A",
          master_metadata_album_artist_name: "Artist 1",
          master_metadata_album_album_name: "Album X",
          spotify_track_uri: "spotify:track:tA",
          spotify_episode_uri: null,
        },
      ]),
    );
    const r = spawnSync(
      process.execPath,
      [
        path.join(root, "scripts", "import-extended-history.mjs"),
        file,
        "--window",
        "2026-10-31T23:49:00Z/2026-10-31T23:51:00Z",
        "--user",
        ownerUid(),
        "--db",
        process.env.TURSO_DATABASE_URL as string,
      ],
      { cwd: root, encoding: "utf8" },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("1 inserted");
    const after = await segs();
    console.log(`71483 import p1: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
    moved(before, after, "2026-10", 1);
    still(before, after, "2026-11", "catalog");
    expect(await through()).toBe(await maxId());
  });

  it("backfill-scan.mjs moves catalog only (v and n +1 for the one row it inserts)", async () => {
    await f1();
    const names = [...Array.from({ length: 68 }, (_, i) => `Cleaned: Mix ${i}`), "Someone - others", "test"];
    for (const [i, name] of names.entries()) {
      await store.upsertStoredPlaylist({ id: `scan${i}`, name, ownerId: "me", image: null, trackCount: 0 });
    }
    await store.storePlaylistTracks("scan0", [asTrack("tA"), { id: "tS", artist: "Artist S", title: "Song S", uri: "spotify:track:tS", durationMs: 100000 }]);
    const before = await segs();
    const run = runScript("backfill-scan.mjs", ["--run"], { db: false });
    expect(run.status, run.out).toBe(0);
    expect(run.out).toContain("Inserted 1 backfill plays");
    const after = await segs();
    console.log(`71483 backfill-scan: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
    moved(before, after, "catalog", 1);
    still(before, after, "2026-10", "2026-11");
    expect(await through()).toBe(await maxId());
  }, 60_000);
});

describe("71483: seeding and the heal", () => {
  it("a database with plays and no seg_seq_through is seeded to the same counts by one plays scan", async () => {
    await f1();
    const c = await rawClient();
    await c.execute("DELETE FROM meta WHERE key LIKE 'seg_seq%'");
    expect(await through()).toBeNull();
    recording = [];
    const m = await store.getHistoryManifest();
    const seen = recording;
    recording = null;
    console.log(`71483 seeded: ${JSON.stringify(m)}; statements ${JSON.stringify(seen)}`);
    expect(m.segments).toEqual([
      ["2026-11", 1, 5],
      ["2026-10", 1, 2],
      ["catalog", 1, 1],
    ]);
    expect(counts(await segs())).toEqual(F1_COUNTS);
    expect(await through()).toBe(await maxId());
    // One scan: the GROUP BY; the only other plays read is the bookmark's MAX(id), a rowid lookup.
    const playsReads = seen.filter((s) => /FROM plays/.test(s));
    expect(playsReads.filter((s) => /GROUP BY/.test(s))).toHaveLength(1);
    expect(playsReads.filter((s) => !/GROUP BY/.test(s)).every((s) => /\(SELECT MAX\(id\) FROM plays\)/.test(s))).toBe(true);
    expect(playsReads).toHaveLength(2);
    // Seeded once: the next read is one meta statement again.
    recording = [];
    await store.getHistoryManifest();
    const again = recording;
    recording = null;
    expect(again).toHaveLength(1);
  });

  it("the daily heal with 2026-10's n corrupted to 9 restores 2 and moves that v only", async () => {
    await f1();
    const c = await rawClient();
    const before = await segs();
    await c.execute({
      sql: "UPDATE meta SET value = ? WHERE key = 'seg_seq:2026-10'",
      args: [JSON.stringify({ v: before["2026-10"].v, n: 9 })],
    });
    await store.recomputeAllTimeStats({ heal: true });
    const after = await segs();
    console.log(`71483 heal: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
    moved(before, after, "2026-10", 0);
    still(before, after, "2026-11", "catalog");
    // Uncorrupted, the heal moves nothing.
    await store.recomputeAllTimeStats({ heal: true });
    expect(await segs()).toEqual(after);
  });
});
