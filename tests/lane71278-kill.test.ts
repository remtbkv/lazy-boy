// Lane 71278 kill tests (lane folder only, copied into a worktree's tests/ to run): the hand
// mutants of scripts/import-tail.mjs and scripts/backfill-from-backstop.mjs that pass every
// existing test. Each case runs the real backfill-from-backstop.mjs as a child process against
// this file's throwaway store (tests/setup.ts) through the lane 8095/8112 helpers; no store URL,
// token or network. Each case keeps to its own day. The K1 case must run first: it needs the
// store's rows in a fixed insertion (rowid) order, so the file keeps its order.
// Landed by lane 71333 for findings 71278-1, 71278-2, 71278-3, 71278-4 and 71278-5.
import { beforeAll, describe, expect, it } from "vitest";
import { type PlayRecord } from "@/lib/db";
import { ownerStore } from "./owner-store";
import { play, q, runScript, skippedAt, writeDump } from "./lane8112-helpers";
import { insertedRuns } from "../scripts/import-tail.mjs";

const owner = ownerStore();
const backfill = (dump: string) => runScript("backfill-from-backstop.mjs", [dump]).out;
const ctx = (r: PlayRecord, contextType: string | null): PlayRecord => ({ ...r, contextType, contextUri: null });

/** A recently-played item as the backstop recorder stores it, with `over` laid on the track. */
const item = (id: string, playedAt: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({
    played_at: playedAt,
    track: {
      id,
      name: `Song ${id}`,
      uri: `spotify:track:${id}`,
      type: "track",
      duration_ms: 180_000,
      artists: [{ name: "Artist" }],
      album: { name: "Album", images: [] },
      ...over,
    },
    context: null,
  });

describe("lane 71278 kill tests", { shuffle: false }, () => {
  beforeAll(async () => {
    await owner.recordPlays([play("seed", "2026-09-01T00:00:00.000Z")]);
  });

  // K1, mutant T1 (import-tail.mjs:25 `const ex = [...existing].sort();` without the sort).
  // The backstop script hands insertedRuns its stored plays in table order (no ORDER BY,
  // backfill-from-backstop.mjs:81), which is not time order once a play landed out of order.
  it("K1 T1: a stored play between two inserts splits them even when stored out of time order", async () => {
    const D = "2026-09-02";
    for (const hh of ["09", "12", "10", "11"]) await owner.recordPlays([play(`k1_${hh}`, `${D}T${hh}:00:00.000Z`)]);
    expect(await skippedAt(`${D}T11:00:00.000Z`)).toBe(0);
    const dump = writeDump("k1.jsonl", [item("k1n1", `${D}T10:30:00.000Z`), item("k1n2", `${D}T11:30:00.000Z`)]);
    expect(backfill(dump)).toContain("2 inserted");
    // 11:00's predecessor is now the 10:30 insert, so its verdict is pending again.
    expect(await skippedAt(`${D}T11:00:00.000Z`)).toBeNull();
    // The function itself, with `existing` unsorted.
    expect(insertedRuns(["05", "01", "09"], ["02", "06"])).toEqual([
      { first: "02", last: "02" },
      { first: "06", last: "06" },
    ]);
  });

  // K2, mutant T4 (import-tail.mjs:64 `ORDER BY played_at ASC, track_id ASC` -> track_id DESC).
  it("K2 T4: of two stored tie-mates after a run, the first in (played_at, track_id) order is re-opened", async () => {
    const D = "2026-09-03";
    await owner.recordPlays([play("k2p", `${D}T09:00:00.000Z`)]);
    await owner.recordPlays([play("k2aa", `${D}T10:30:00.000Z`)]);
    await owner.recordPlays([play("k2zz", `${D}T10:30:00.000Z`)]);
    expect(await skippedAt(`${D}T10:30:00.000Z`, "k2aa")).toBe(0);
    expect(backfill(writeDump("k2.jsonl", [item("k2n", `${D}T10:10:00.000Z`)]))).toContain("1 inserted");
    // k2aa's predecessor is now the insert; k2zz's is still k2aa.
    expect(await skippedAt(`${D}T10:30:00.000Z`, "k2aa")).toBeNull();
  });

  // K3, mutant T6 (import-tail.mjs:63 successor arm without `AND ${NOT_BACKFILL}`). A backfill
  // row (scripts/backfill-scan.mjs writes them at 2026-05-30T00:00:00.000Z) right after a run
  // takes no part in a verdict, so the verdicted play after it is the one re-opened.
  it("K3 T6: a backfill row right after a run is passed over for the verdicted play after it", async () => {
    const D = "2026-09-04";
    await owner.recordPlays([play("k3a", `${D}T10:00:00.000Z`)]);
    await owner.recordPlays([ctx(play("k3bf", `${D}T10:20:00.000Z`), "backfill")]);
    await owner.recordPlays([play("k3b", `${D}T10:30:00.000Z`)]);
    expect(await skippedAt(`${D}T10:30:00.000Z`)).toBe(0);
    expect(backfill(writeDump("k3.jsonl", [item("k3n", `${D}T10:10:00.000Z`)]))).toContain("1 inserted");
    expect(await skippedAt(`${D}T10:30:00.000Z`)).toBeNull();
  });

  // K5, mutant B1 (backfill-from-backstop.mjs:83/:92/:93 dedupe key without played_at).
  it("K5 B1: a new play of a track already in the store is inserted", async () => {
    const D = "2026-09-06";
    await owner.recordPlays([play("k5rep", `${D}T09:00:00.000Z`)]);
    expect(backfill(writeDump("k5.jsonl", [item("k5rep", `${D}T11:00:00.000Z`)]))).toContain("1 inserted");
    expect(await q("SELECT played_at FROM plays WHERE track_id = 'k5rep' ORDER BY played_at")).toEqual([
      { played_at: `${D}T09:00:00.000Z` },
      { played_at: `${D}T11:00:00.000Z` },
    ]);
  });

  // K6, mutant B2 (backfill-from-backstop.mjs:98 `INSERT OR IGNORE INTO tracks` -> OR REPLACE).
  it("K6 B2: a stored track row is never clobbered by the dump's copy", async () => {
    const D = "2026-09-07";
    await owner.recordPlays([
      { ...play("k6t", `${D}T09:00:00.000Z`), name: "Stored", album: "Stored LP", albumImage: "stored-art" },
    ]);
    const dump = writeDump("k6.jsonl", [
      item("k6t", `${D}T11:00:00.000Z`, { name: "Dumped", album: { name: "Dump LP", images: [] } }),
    ]);
    expect(backfill(dump)).toContain("1 inserted");
    expect(await q("SELECT name, album, album_image, duration_ms FROM tracks WHERE id = 'k6t'")).toEqual([
      { name: "Stored", album: "Stored LP", album_image: "stored-art", duration_ms: 180_000 },
    ]);
  });

  // K7, mutant B3 (backfill-from-backstop.mjs:61 `if (!artist) return null;` dropped).
  it("K7 B3: an artist-less track is skipped (no track row, no play)", async () => {
    const D = "2026-09-08";
    expect(backfill(writeDump("k7.jsonl", [item("k7na", `${D}T10:00:00.000Z`, { artists: [] })]))).toContain(
      "0 inserted",
    );
    expect(await q("SELECT track_id FROM plays WHERE track_id = 'k7na'")).toEqual([]);
    expect(await q("SELECT id FROM tracks WHERE id = 'k7na'")).toEqual([]);
  });

  // K8, mutant B4 (backfill-from-backstop.mjs:69 the images[0] fallback dropped).
  it("K8 B4: an album with one image stores that image", async () => {
    const D = "2026-09-09";
    const dump = writeDump("k8.jsonl", [
      item("k8one", `${D}T10:00:00.000Z`, { album: { name: "One", images: [{ url: "only-img" }] } }),
    ]);
    expect(backfill(dump)).toContain("1 inserted");
    expect(await q("SELECT album_image FROM tracks WHERE id = 'k8one'")).toEqual([{ album_image: "only-img" }]);
  });

  // K9, mutant B5 (backfill-from-backstop.mjs:68 `?? null` -> `?? ""`); the sync writes
  // `album: r.track.album ?? null` (src/lib/sync/history.ts:37).
  it("K9 B5: a track with no album stores a NULL album, as the sync does", async () => {
    const D = "2026-09-10";
    expect(backfill(writeDump("k9.jsonl", [item("k9noalb", `${D}T10:00:00.000Z`, { album: undefined })]))).toContain(
      "1 inserted",
    );
    expect(await q("SELECT album, album_image FROM tracks WHERE id = 'k9noalb'")).toEqual([
      { album: null, album_image: null },
    ]);
  });

  // K10, mutant B8 (backfill-from-backstop.mjs:59 `!raw.id ||` dropped).
  it("K10 B8: a track with no id is skipped", async () => {
    const D = "2026-09-11";
    expect(backfill(writeDump("k10.jsonl", [item("unused", `${D}T10:00:00.000Z`, { id: null })]))).toContain(
      "0 inserted",
    );
    expect(await q("SELECT COUNT(*) AS n FROM plays WHERE played_at = ?", [`${D}T10:00:00.000Z`])).toEqual([{ n: 0 }]);
  });
});
