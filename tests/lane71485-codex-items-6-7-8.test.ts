// Lane 71485: Codex review items 6, 7 and 8 (the director's CODEX_REVIEW_0835.md), each a hypothesis about lane
// 71483's segment versions until a test here shows it. A case named "(not reproduced)" passed at its branch point
// and stands as a known answer; the others failed there for the reason their names give.
//
//   6  one atomic seed-if-absent shared by readers and writers, versions monotonic, count drift recorded
//   7  affected segments derived inside the mutation's transaction (an orphan flip's bump is a second round trip)
//   8  script writes: each committed catalog backfill batch counted, migrate-skip-rule's verdicts versioned,
//      import-tail's two edges in two months
//
// F1 (tests/fixtures/history-f1.ts) on the throwaway store (tests/setup.ts).
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

// A switch that fails the next write batch made only of segment bumps (segBumpStmts' form), standing in for a call
// cut off after the statement it bumps for.
let failNextBumpBatch = false;
vi.mock("@libsql/client", async (orig) => {
  const real = (await orig()) as typeof import("@libsql/client");
  return {
    ...real,
    createClient: (cfg: Parameters<typeof real.createClient>[0]) => {
      const c = real.createClient(cfg);
      const batch = c.batch.bind(c);
      const sqlOf = (s: unknown) => (typeof s === "string" ? s : String((s as { sql: string }).sql));
      c.batch = (async (stmts: Parameters<typeof batch>[0], mode?: Parameters<typeof batch>[1]) => {
        const onlyBumps = stmts.length > 0 && stmts.every((s) => /^UPDATE meta SET value = json_set\(meta\.value, '\$\.v'/.test(sqlOf(s).trim()));
        if (failNextBumpBatch && mode === "write" && onlyBumps) {
          failNextBumpBatch = false;
          throw new Error("cut off before the bump (test)");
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
  return (await (await rawClient()).execute({ sql: text, args })).rows;
}
type Seq = { v: number; n: number };
async function segs(): Promise<Record<string, Seq>> {
  const out: Record<string, Seq> = {};
  for (const r of await sql("SELECT key, value FROM meta WHERE key LIKE 'seg_seq:%' ORDER BY key")) {
    out[String(r.key).slice("seg_seq:".length)] = JSON.parse(String(r.value)) as Seq;
  }
  return out;
}
async function trueCounts(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const r of await sql(
    "SELECT CASE WHEN context_type = 'backfill' THEN 'catalog' ELSE substr(played_at, 1, 7) END AS seg, COUNT(*) AS n FROM plays GROUP BY seg",
  )) {
    out[String(r.seg)] = Number(r.n);
  }
  return out;
}
const counts = (s: Record<string, Seq>) => Object.fromEntries(Object.entries(s).map(([k, x]) => [k, x.n]));

async function f1(labels: F1Label[] = ALL, rec: (l: F1Label) => PlayRecord = f1Record): Promise<void> {
  await resetStore();
  await (await rawClient()).batch(f1CatalogSql(), "write");
  for (const l of labels) await store.recordPlays([rec(l)]);
}
const asTrack = (id: keyof typeof F1_TRACKS): Track => {
  const t = F1_TRACKS[id];
  return { id: t.id, artist: t.artist, title: t.name, uri: `spotify:track:${t.id}`, album: t.album ?? undefined, albumImage: t.albumImage, durationMs: t.durationMs ?? undefined };
};

describe("Codex item 6: the seed, the count step and the heal", () => {
  it("(not reproduced) seeds and writers racing from an unseeded store: counts exact, no version ever goes back", async () => {
    // F1's rows written raw (an older build: no seg_seq rows, no bookmark), then readers that seed and writers that
    // count, started together, several rounds.
    await resetStore();
    const c = await rawClient();
    await c.batch(f1CatalogSql(), "write");
    for (const l of ALL) await store.recordPlays([f1Record(l)]);
    await c.execute("DELETE FROM meta WHERE key LIKE 'seg_seq%'");
    const seen: Record<string, number[]> = {};
    const note = (m: { segments: [string, number, number][] }) => {
      for (const [s, v] of m.segments) (seen[s] ??= []).push(v);
    };
    const extra = (i: number): PlayRecord => ({ ...f1Record("p6"), trackId: `tR${i}`, uri: `spotify:track:tR${i}`, name: `Song R${i}`, playedAt: `2026-11-2${i}T10:00:00.000Z` });
    for (let round = 0; round < 3; round++) {
      const ms = await Promise.all([
        store.getHistoryManifest(),
        store.recordPlays([extra(round)]),
        store.getHistoryManifest(),
        store.recordPlays([extra(round)]),
      ]);
      note(ms[0] as never);
      note(ms[2] as never);
      note(await store.getHistoryManifest());
    }
    expect(counts(await segs())).toEqual(await trueCounts());
    const last = await segs();
    for (const [s, vs] of Object.entries(seen)) {
      for (const v of vs) expect(v, `${s} served ${v} above the final ${last[s].v}`).toBeLessThanOrEqual(last[s].v);
    }
    // Each segment's final version is above every version a reader saw before the last write to it.
    expect(last["2026-11"].v).toBeGreaterThan(1);
  });

  it("the daily heal records the count drift it repairs (meta.seg_drift: the segment, the stored n, the recount)", async () => {
    await f1();
    const before = await segs();
    await sql("UPDATE meta SET value = ? WHERE key = 'seg_seq:2026-10'", [JSON.stringify({ v: before["2026-10"].v, n: 9 })]);
    await sql("DELETE FROM meta WHERE key = 'seg_drift'");
    await store.recomputeAllTimeStats({ heal: true });
    const rows = await sql("SELECT value FROM meta WHERE key = 'seg_drift'");
    expect(rows, "no meta.seg_drift row after a repaired count").toHaveLength(1);
    const drift = JSON.parse(String(rows[0].value)) as { at: string; segments: [string, number, number][] };
    expect(drift.segments).toEqual([["2026-10", 9, 2]]);
    expect(Number.isNaN(Date.parse(drift.at))).toBe(false);
    // Uncorrupted, the heal records nothing new.
    await sql("DELETE FROM meta WHERE key = 'seg_drift'");
    await store.recomputeAllTimeStats({ heal: true });
    expect(await sql("SELECT value FROM meta WHERE key = 'seg_drift'")).toHaveLength(0);
  });
});

describe("Codex item 7: the bump commits with the write it versions", () => {
  it("an orphan flip whose call is cut off right after the flip's statement leaves no flipped row unversioned", async () => {
    const PL = "PL71485";
    await resetStore();
    const other = { id: "tX", artist: "Artist X", title: "Song X", uri: "spotify:track:tX", durationMs: 100000 };
    await store.storePlaylistTracks(PL, [asTrack("tB"), other]);
    await (await rawClient()).batch(f1CatalogSql(), "write");
    const fromPl = (l: F1Label): PlayRecord =>
      l === "p2" ? { ...f1Record(l), contextType: "playlist", contextUri: `spotify:playlist:${PL}` } : f1Record(l);
    for (const l of ALL) await store.recordPlays([fromPl(l)]);
    const orphanOfP2 = async () => Number((await sql("SELECT ctx_orphan FROM plays WHERE played_at = ?", [F1_PLAYS[1].playedAt]))[0].ctx_orphan);
    expect(await orphanOfP2()).toBe(0);
    const before = await segs();
    failNextBumpBatch = true;
    await store.storePlaylistTracks(PL, [other]).catch(() => null);
    failNextBumpBatch = false;
    const after = await segs();
    // Either the flip did not commit, or 2026-10's version moved with it.
    const flipped = (await orphanOfP2()) === 1;
    expect(flipped && after["2026-10"].v === before["2026-10"].v, `p2 flipped with 2026-10 still at v ${before["2026-10"].v}`).toBe(false);
  });

  it("(not reproduced) an ignored re-insert and an unchanged track write move no version", async () => {
    await f1();
    const before = await segs();
    // The same plays again, then each track re-stored unchanged through a playlist and Liked Songs.
    await store.recordPlays(ALL.map(f1Record));
    await store.storePlaylistTracks("PLsame", [asTrack("tA"), asTrack("tB")]);
    const mid = await segs();
    await store.storePlaylistTracks("PLsame", [asTrack("tA"), asTrack("tB")]);
    await store.storeSavedTracks([{ ...asTrack("tA"), addedAt: "2026-11-01T00:00:00Z" }]);
    await store.storeSavedTracks([{ ...asTrack("tA"), addedAt: "2026-11-01T00:00:00Z" }]);
    const after = await segs();
    expect(mid).toEqual(before);
    expect(after).toEqual(before);
  });
});

describe("Codex item 8: script writes", () => {
  it("backfill-scan.mjs cut off after its first committed batch: that batch's rows are counted and versioned", async () => {
    await f1();
    const names = [...Array.from({ length: 68 }, (_, i) => `Cleaned: Mix ${i}`), "Someone - others", "test"];
    for (const [i, name] of names.entries()) {
      await store.upsertStoredPlaylist({ id: `scan${i}`, name, ownerId: "me", image: null, trackCount: 0 });
    }
    const many = Array.from({ length: 230 }, (_, i) => ({ id: `tS${i}`, artist: "Artist S", title: `Song S${i}`, uri: `spotify:track:tS${i}`, durationMs: 100000 }));
    await store.storePlaylistTracks("scan0", many);
    // The second batch's first insert aborts: 1 catalog row (k1) + 200 from the first batch are already there.
    await sql(`CREATE TRIGGER t71485_cut BEFORE INSERT ON plays
               WHEN NEW.context_type = 'backfill' AND (SELECT COUNT(*) FROM plays WHERE context_type = 'backfill') >= 201
               BEGIN SELECT RAISE(ABORT, 'cut off (test)'); END`);
    const before = await segs();
    try {
      const run = runScript("backfill-scan.mjs", ["--run"], { db: false });
      expect(run.status, run.out).not.toBe(0);
    } finally {
      await sql("DROP TRIGGER IF EXISTS t71485_cut");
    }
    expect((await trueCounts()).catalog).toBe(201);
    const after = await segs();
    expect(after.catalog.n, "the committed batch's rows are not in catalog's n").toBe(201);
    expect(after.catalog.v).toBeGreaterThan(before.catalog.v);
  }, 60_000);

  it("migrate-skip-rule.mjs --apply moves the version of each month whose verdicts it writes, and no other", async () => {
    await f1();
    // An older verdict on p6 (2026-11): the migration re-rules it to 0.
    await sql("UPDATE plays SET skipped = 1 WHERE played_at = ?", [F1_PLAYS[5].playedAt]);
    const before = await segs();
    const run = runScript("migrate-skip-rule.mjs", ["--apply"], { db: false });
    expect(run.status, run.out).toBe(0);
    expect(run.out).toContain("verdicts to write         1");
    const after = await segs();
    expect(after["2026-11"].v, "2026-11's version").toBeGreaterThan(before["2026-11"].v);
    expect(after["2026-11"].n).toBe(before["2026-11"].n);
    expect(after["2026-10"]).toEqual(before["2026-10"]);
    expect(after.catalog).toEqual(before.catalog);
  }, 60_000);

  it("(not reproduced) an import whose run sits in 2026-10 and whose re-opened successor is in 2026-11 moves both", async () => {
    // Without p2: the import inserts it, its successor p3 is November's first play.
    await f1(["p1", "p3", "p4", "p5", "p6", "p7"]);
    const before = await segs();
    const file = path.join(scratch, "Streaming_History_Audio_2026_71485.json");
    writeFileSync(
      file,
      JSON.stringify([
        {
          ts: F1_PLAYS[1].playedAt.replace(".000Z", "Z"),
          ms_played: 180_000,
          master_metadata_track_name: "Song B",
          master_metadata_album_artist_name: "Artist 2",
          master_metadata_album_album_name: "Album Y",
          spotify_track_uri: "spotify:track:tB",
          spotify_episode_uri: null,
        },
      ]),
    );
    const r = spawnSync(
      process.execPath,
      [path.join(root, "scripts", "import-extended-history.mjs"), file, "--window", "2026-10-31T23:52:00Z/2026-10-31T23:54:00Z", "--user", ownerUid(), "--db", process.env.TURSO_DATABASE_URL as string],
      { cwd: root, encoding: "utf8" },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("1 inserted");
    const after = await segs();
    expect(after["2026-10"].n).toBe(before["2026-10"].n + 1);
    expect(after["2026-10"].v).toBeGreaterThan(before["2026-10"].v);
    expect(after["2026-11"].v).toBeGreaterThan(before["2026-11"].v);
    expect(after["2026-11"].n).toBe(before["2026-11"].n);
    expect(after.catalog).toEqual(before.catalog);
  }, 60_000);
});
