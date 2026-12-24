// Lane 71442 (findings 71432-1 to 71432-4, from lane 71432's copied-code drift audit):
// scripts/bench-reads.mjs says its SQL is "copied verbatim from src/lib/db.ts where named" and its
// search payloads are "built exactly as db.ts builds them", and db.ts's readPlaysByDay cites the
// bench's `day` mode as its evidence. Each copy is sliced out of the script at run time and run
// beside db.ts on the same planted throwaway store, in the way of lane70191's slice test, with the
// inputs lane 71432's drift runs used, so the copy drifting from db.ts fails here.
//
//   71432-1 HIST and ALLTIME: db.ts drops skipped plays (NOT_SKIPPED); the old copies did not.
//   71432-2 DAILY/dailyArgs: db.ts drops backfill plays, selects p.skipped, reaches back to the
//           last real play before the cutoff and puts the cutoff at the oldest day's local
//           midnight (70115-1); the old copy was the instant cutoff with none of that.
//   71432-3 the `day` mode's NEW (and OLD): db.ts drops backfill and skipped plays; the old pair
//           did not.
//   71432-4 the library payload: db.ts lists no playlist the interner maps to -1 (a name of "");
//           the old copy did.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Client, InStatement } from "@libsql/client";
import { addDays, dayStartSec, todayIn } from "@/lib/play-day";
import { ownerStore } from "./owner-store";
import { rawClient, resetStore } from "./adversarial/helpers";

const store = ownerStore();
const repo = path.resolve(__dirname, "..");
const benchSrc = () => fs.readFileSync(path.join(repo, "scripts/bench-reads.mjs"), "utf8");
const dbSrc = () => fs.readFileSync(path.join(repo, "src/lib/db.ts"), "utf8");

/** `src` from the first `from` marker up to (not including) the first `to` marker after it. */
function slice(src: string, from: string, to: string, what: string): string {
  const a = src.indexOf(from);
  const b = a < 0 ? -1 : src.indexOf(to, a);
  if (a < 0 || b < 0) throw new Error(`${what}: markers not found`);
  return src.slice(a, b);
}

type Stmt = { sql: string; args: Record<string, string> };
type Bench = {
  HIST: (join: string) => string;
  ALLTIME: string;
  DAILY: (join: string) => string;
  dailyArgs: () => { cutoff: string };
  OLD: (day: string) => Stmt;
  NEW: (day: string) => Stmt;
};

/** The bench's SQL block (sourceExpr through the last constant before the helpers) and its
 *  `day` mode's OLD/NEW, evaluated together so OLD/NEW see the block's constants. */
function bench(offsetMin: number): Bench {
  const src = benchSrc();
  const sql = slice(src, "const sourceExpr = (p, c) =>", "// ── helpers", "bench-reads.mjs SQL block");
  const day = slice(
    src,
    "  const m = Math.max(-720, Math.min(840, Math.round(offsetMin) || 0));",
    "  const client = mkPrimary();",
    "bench-reads.mjs modeDay",
  );
  return new Function("offsetMin", `${sql}\n${day}\nreturn { HIST, ALLTIME, DAILY, dailyArgs, OLD, NEW };`)(
    offsetMin,
  ) as Bench;
}

const rows = async (c: Client, stmt: InStatement) =>
  (await c.execute(stmt)).rows.map((r) => ({ ...r }));

type P = { id: string; at: string; ctx?: string | null; skipped?: number | null };
async function plant(plays: P[], extra: string[] = []): Promise<Client> {
  const c = await rawClient();
  await resetStore();
  await c.batch(
    [
      "INSERT INTO tracks (id, name, artist, uri, album, duration_ms) VALUES ('t1', 'The Song', 'Artist A', 'spotify:track:t1', 'Alb', 200000)",
      "INSERT INTO tracks (id, name, artist, uri, album, duration_ms) VALUES ('t2', 'Other', 'Artist B', 'spotify:track:t2', 'Alb', 200000)",
      ...plays.map((p) => ({
        sql: "INSERT INTO plays (track_id, played_at, context_type, skipped, ctx_orphan) VALUES (?, ?, ?, ?, 0)",
        args: [p.id, p.at, p.ctx ?? null, p.skipped ?? 0],
      })),
      ...extra,
    ],
    "write",
  );
  return c;
}

describe("bench-reads.mjs's copies against db.ts", () => {
  beforeEach(resetStore, 60_000);
  afterEach(() => {
    vi.useRealTimers();
  });

  it("71432-1 a skipped play: the bench's HIST and ALLTIME drop it, as searchHistory and readAllTimePlays do", async () => {
    const c = await plant([
      { id: "t1", at: "2026-07-12T10:00:00.000Z", skipped: 1 },
      { id: "t1", at: "2026-07-12T10:04:00.000Z", skipped: 0 },
    ]);
    const b = bench(0);
    const dbHist = (await store.searchHistory("the", 300)).map((r) => ({ ...r }));
    const benchHist = await rows(c, { sql: b.HIST("LEFT"), args: ["%the%", "%the%", 300] });
    const dbAll = (await store.getAllTimePlays(50)).map((r) => ({ ...r }));
    const benchAll = await rows(c, { sql: b.ALLTIME, args: [50] });
    console.log(
      `[71442] HIST db=${JSON.stringify(dbHist.map((r) => r.lastPlayed))} bench=${JSON.stringify(benchHist.map((r) => r.lastPlayed))}\n` +
        `[71442] ALLTIME db=${JSON.stringify(dbAll.map((r) => r.plays))} bench=${JSON.stringify(benchAll.map((r) => r.plays))}`,
    );
    expect(dbHist.map((r) => r.lastPlayed)).toEqual(["2026-07-12T10:04:00.000Z"]);
    expect(benchHist).toEqual(dbHist);
    expect(dbAll.map((r) => [r.plays, r.firstPlayed])).toEqual([[1, "2026-07-12T10:04:00.000Z"]]);
    expect(benchAll).toEqual(dbAll);
  });

  it("71432-2 a backfill play and a play 20 days back: the bench's DAILY fetches what readDailyStats fetches", async () => {
    // db.ts's cutoff lines and fetch, sliced from readDailyStats and run at the same pinned now.
    const src = dbSrc();
    // Ends at readDailyFrom since 71754 row 2 split the fetch out of readDailyStats (lane 71758). Since lane 72720
    // (call 2 A) the cutoff is lib/play-day.ts's day start in the user's zone, an offset here.
    const dbCut = slice(src, "  const edgeDay = addDays(todayIn(zone), -(days + 2));", "  return readDailyFrom(", "db.ts readDailyStats cutoff");
    expect(src).toContain("  return readDailyFrom(u, zone, isoAt(dayStartSec(edgeDay, zone)), days);");
    const dbSql = src.match(/sql: `(SELECT p\.played_at AS playedAt, p\.track_id AS trackId, t\.duration_ms AS durationMs,\s*p\.skipped AS skipped[\s\S]*?)`,/);
    const notBackfill = src.match(/const NOT_BACKFILL = `([^`]*)`;/);
    if (!dbSql || !notBackfill) throw new Error("db.ts: readDailyStats pieces not found");
    const dbCutoff = (zone: number, days: number) =>
      new Function("addDays", "todayIn", "dayStartSec", "zone", "days", `${dbCut}\nreturn new Date(dayStartSec(edgeDay, zone) * 1000).toISOString();`)(
        addDays,
        todayIn,
        dayStartSec,
        zone,
        days,
      ) as string;
    const dbDaily = new Function("NOT_BACKFILL", "return `" + dbSql[1] + "`;")(notBackfill[1]) as string;

    const now = Date.parse("2026-12-18T06:41:17.847Z"); // lane 71432's run
    const iso = (ms: number) => new Date(ms).toISOString();
    const c = await plant([
      { id: "t1", at: iso(now - 20 * 86_400_000) },
      { id: "t1", at: iso(now - 86_400_000), ctx: "backfill" },
      { id: "t2", at: iso(now - 3_600_000) },
    ]);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    const b = bench(0);
    const benchArgs = b.dailyArgs();
    const cutoff = dbCutoff(0, 14);
    vi.useRealTimers();
    const dbRows = await rows(c, { sql: dbDaily, args: { cutoff } });
    const benchRows = await rows(c, { sql: b.DAILY("LEFT"), args: benchArgs });
    const label = (r: Record<string, unknown>) => `${r.trackId}@${String(r.playedAt).slice(0, 10)}`;
    console.log(
      `[71442] DAILY db=${JSON.stringify(dbRows.map(label))} cutoff ${cutoff}\n` +
        `[71442] DAILY bench=${JSON.stringify(benchRows.map(label))} cutoff ${benchArgs.cutoff}`,
    );
    expect(cutoff).toBe("2026-12-02T00:00:00.000Z");
    expect(dbRows.map(label)).toEqual(["t1@2026-11-28", "t2@2026-12-18"]);
    expect(benchArgs).toEqual({ cutoff });
    expect(benchRows).toEqual(dbRows);
  });

  it("71432-3 a backfill and a skipped play on the day: the bench's NEW and OLD return what getPlaysByDay returns", async () => {
    const c = await plant([
      { id: "t1", at: "2026-07-12T09:00:00.000Z", ctx: "backfill" },
      { id: "t1", at: "2026-07-12T10:00:00.000Z", skipped: 1 },
      { id: "t2", at: "2026-07-12T11:00:00.000Z" },
    ]);
    const b = bench(0);
    const db = (await store.getPlaysByDay("2026-07-12", 0)).map((r) => ({ ...r }));
    const benchNew = await rows(c, b.NEW("2026-07-12"));
    const benchOld = await rows(c, b.OLD("2026-07-12"));
    const label = (r: Record<string, unknown>) => `${r.name} plays=${r.plays}`;
    console.log(
      `[71442] day db=${JSON.stringify(db.map(label))} NEW=${JSON.stringify(benchNew.map(label))} OLD=${JSON.stringify(benchOld.map(label))}`,
    );
    expect(db.map(label)).toEqual(["Other plays=1"]);
    expect(benchNew).toEqual(db);
    // The pair differs only by the range bound, so OLD answers the same.
    expect(benchOld).toEqual(benchNew);
  });

  it('71432-4 a playlist named "": the bench\'s library payload lists no membership for it, as readLibraryIndex does', async () => {
    const c = await plant(
      [],
      [
        "INSERT INTO playlists (id, name, owner_id, image, track_count, position) VALUES ('p1', '', 'me', NULL, 1, 0)",
        "INSERT INTO playlist_tracks (playlist_id, position, track_id) VALUES ('p1', 0, 't1')",
      ],
    );
    const src = benchSrc();
    const mode = src.slice(src.indexOf("async function modeSearch()"));
    const libSql = slice(mode, "  const LIB_MEMBERS = `", "  const HIST_INDEX = `", "bench-reads.mjs LIB_ SQL");
    const { LIB_MEMBERS, LIB_SAVED, LIB_LISTS } = new Function(
      `${libSql}\nreturn { LIB_MEMBERS, LIB_SAVED, LIB_LISTS };`,
    )() as Record<string, string>;
    const helpers = slice(mode, "  const interner = () => {", "  // Both payloads, built exactly", "bench-reads.mjs interner/key");
    const build = slice(mode, "  const li = { images: interner()", "  const hi = { images: interner()", "bench-reads.mjs library loop");
    const [members, saved, lists] = [
      (await c.execute(LIB_MEMBERS)).rows,
      (await c.execute(LIB_SAVED)).rows,
      (await c.execute(LIB_LISTS)).rows,
    ];
    const benchTracks = new Function("members", "saved", "lists", `${helpers}\n${build}\nreturn libTracks;`)(
      members,
      saved,
      lists,
    ) as unknown[];
    const db = await store.getLibraryIndex(null);
    console.log(`[71442] library db=${JSON.stringify(db.tracks)} bench=${JSON.stringify(benchTracks)}`);
    expect(db.tracks).toEqual([["The Song", "Artist A", -1, 0, []]]);
    expect(benchTracks).toEqual(db.tracks);
  });
});
