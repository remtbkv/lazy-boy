// Lane 71480 (P2a, docs/multi-user/PLAN.md §8.3; lane 71479's PLAN_LANES.md "71480 P2a"):
// plays.listened_ms on the write path. NULL is pending; the skip pass rules it from the same
// predecessor as `skipped` (real plays ordered (played_at, track_id), skipped ones included);
// every statement that re-opens `skipped` re-opens `listened_ms` (the pairing rule); a pass that
// fills either, and importTailStmts, set meta.alltime_dirty = '1'.
//
// Known answers from fixture F1 (tests/fixtures/history-f1.ts), on the real store
// (tests/setup.ts), recorded through the owner's recordPlays one play per call as the harvest
// delivers them.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ownerStore, ownerUid } from "./owner-store";
import { rawClient, resetStore } from "./adversarial/helpers";
import { F1_CATALOG, F1_PLAYS, f1CatalogSql, f1Play, f1Record, type F1Label } from "./fixtures/history-f1";

const store = ownerStore();
const root = path.resolve(__dirname, "..");
const scratch = mkdtempSync(path.join(tmpdir(), "lazyboy-71480-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type Row = { playedAt: string; contextType: string | null; skipped: number | null; listenedMs: number | null };

async function rows(): Promise<Row[]> {
  const c = await rawClient();
  const r = await c.execute(
    `SELECT played_at AS playedAt, context_type AS contextType, skipped, listened_ms AS listenedMs
     FROM plays ORDER BY played_at, track_id`,
  );
  return r.rows.map((x) => ({
    playedAt: String(x.playedAt),
    contextType: x.contextType === null ? null : String(x.contextType),
    skipped: x.skipped === null ? null : Number(x.skipped),
    listenedMs: x.listenedMs === null ? null : Number(x.listenedMs),
  }));
}

/** label -> [skipped, listened_ms] for the real plays the store holds. */
async function verdicts(): Promise<Record<string, [number | null, number | null]>> {
  const out: Record<string, [number | null, number | null]> = {};
  for (const r of await rows()) {
    if (r.contextType === "backfill") continue;
    const p = F1_PLAYS.find((x) => x.playedAt === r.playedAt);
    out[p ? p.label : r.playedAt] = [r.skipped, r.listenedMs];
  }
  return out;
}

const expected = (labels: F1Label[] = F1_PLAYS.map((p) => p.label)) =>
  Object.fromEntries(labels.map((l) => [l, [f1Play(l).skipped, f1Play(l).listenedMs]]));

async function meta(key: string): Promise<string | null> {
  const c = await rawClient();
  const r = await c.execute({ sql: "SELECT value FROM meta WHERE key = ?", args: [key] });
  return r.rows[0] ? String(r.rows[0].value) : null;
}

async function deliver(order: F1Label[]): Promise<void> {
  for (const l of order) await store.recordPlays([f1Record(l)]);
}

describe("71480: F1 delivered in order p1..p7, then the catalog row by raw SQL", () => {
  it("every row's skipped and listened_ms equal F1's table; the catalog row keeps NULL", async () => {
    await resetStore();
    await deliver(["p1", "p2", "p3", "p4", "p5", "p6", "p7"]);
    const c = await rawClient();
    await c.batch(f1CatalogSql(), "write");
    const got = await verdicts();
    console.log(`71480 in-order verdicts ${JSON.stringify(got)}`);
    expect(got).toEqual(expected());
    const k1 = (await rows()).find((r) => r.contextType === "backfill");
    // Binding change (REPORT.md): backfill-scan.mjs writes no verdict, and no pass rules a catalog
    // row, so k1's skipped stays NULL (F1's table says 0; both read as not skipped).
    expect(k1).toEqual({ playedAt: F1_CATALOG.playedAt, contextType: "backfill", skipped: null, listenedMs: null });
    // Lane 71482 (P2b): each tail append lands ruled and the totals advance in its batch, so no
    // pass fills anything and the dirty flag stays clear (here it said the filling passes set it).
    expect(await meta("alltime_dirty")).toBeNull();
  });
});

describe("71480: out-of-order deliveries end with the same values", () => {
  it("p6, p7, p1, p2, p3, p4, p5 (PLAN_LANES's order)", async () => {
    await resetStore();
    await deliver(["p6", "p7", "p1", "p2", "p3", "p4", "p5"]);
    const got = await verdicts();
    console.log(`71480 out-of-order (stated) verdicts ${JSON.stringify(got)}`);
    expect(got).toEqual(expected());
  });

  // Added by lane 71480 (Binding changes): in the stated order no re-opened successor changes its
  // value (every insert's successor is p6, whose run is capped at its song either way), so a
  // re-open that left listened_ms stale would still pass. Here p3 lands last, between p2 and p4:
  // p4's predecessor moves from p2 (8 min before, a full play) to p3 (30 s before, a skip).
  it("p6, p7, p1, p2, p4, p5, p3: p3's successor p4 is re-opened and re-ruled from p3", async () => {
    await resetStore();
    await deliver(["p6", "p7", "p1", "p2", "p4", "p5"]);
    const before = await verdicts();
    console.log(`71480 out-of-order p4 before p3 lands ${JSON.stringify(before.p4)}`);
    expect(before.p4).toEqual([0, 180000]);
    await deliver(["p3"]);
    const got = await verdicts();
    console.log(`71480 out-of-order (p3 last) verdicts ${JSON.stringify(got)}`);
    expect(got).toEqual(expected());
  });
});

describe("71480: an import through import-extended-history.mjs", () => {
  it("p4 imported alone after the other six leaves its run's edges pending; the next recordPlays rules them", async () => {
    await resetStore();
    await deliver(["p1", "p2", "p3", "p5", "p6", "p7"]);
    const c = await rawClient();
    // Cleared here so the import's own statement is what sets it below.
    await c.execute("DELETE FROM meta WHERE key = 'alltime_dirty'");
    const p4 = f1Play("p4");
    const file = path.join(scratch, "Streaming_History_Audio_2026_0.json");
    writeFileSync(
      file,
      JSON.stringify([
        {
          ts: p4.playedAt.replace(".000Z", "Z"),
          ms_played: 30_000,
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
      [
        path.join(root, "scripts", "import-extended-history.mjs"),
        file,
        "--window",
        "2026-11-01T00:00:31Z/2026-11-01T00:11:59Z",
        "--user",
        ownerUid(),
        "--db",
        process.env.TURSO_DATABASE_URL as string,
      ],
      { cwd: root, encoding: "utf8" },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("1 inserted");
    const after = await verdicts();
    console.log(`71480 after the import ${JSON.stringify(after)}`);
    // p4 (inserted) and p5 (the run's successor) are pending in both columns; p3, the run's
    // predecessor, is re-opened too (import-tail.mjs re-opens both edges).
    expect(after.p4).toEqual([null, null]);
    expect(after.p5).toEqual([null, null]);
    expect(after.p3).toEqual([null, null]);
    expect({ p1: after.p1, p2: after.p2, p6: after.p6, p7: after.p7 }).toEqual(expected(["p1", "p2", "p6", "p7"]));
    expect(await meta("alltime_dirty")).toBe("1");

    // The next harvest re-delivers the recently-played window, which holds them.
    await store.recordPlays(F1_PLAYS.map((p) => f1Record(p.label)));
    const got = await verdicts();
    console.log(`71480 after the next recordPlays ${JSON.stringify(got)}`);
    expect(got).toEqual(expected());
    // Lane 71482 (P2b): the same call recomputes the totals on the flag the import set and the
    // pass set again, and the recompute clears it (here it stayed '1').
    expect(await meta("alltime_dirty")).toBeNull();
  });
});
