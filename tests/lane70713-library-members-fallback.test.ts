// Lane 70713 (hand mutants over db.ts's store sizing, since c3bd014c). modeledLibraryMembers'
// docstring: "The calibration size until a scan has recorded it", and its catch: "keep the
// calibration default". These rows pin the fallback where tests/lane70680-empty-library-members.test.ts
// does not reach: the meta read failing, and a recorded `members` that is negative or not finite
// (no scan writes either: the scan stores a SQL COUNT/sum). Store: 20 saved tracks, no playlists,
// as in lane 70680's test. The failed read wraps the store client's execute as
// tests/lane8596-record-plays-successor-reset-in-batch-70114-2-3.test.ts wraps batch.
import { beforeAll, describe, expect, it, vi } from "vitest";

let failNextArg: string | null = null;
vi.mock("@libsql/client", async (orig) => {
  const real = (await orig()) as typeof import("@libsql/client");
  return {
    ...real,
    createClient: (cfg: Parameters<typeof real.createClient>[0]) => {
      const c = real.createClient(cfg);
      const execute = c.execute.bind(c) as (s: unknown, a?: unknown) => ReturnType<typeof c.execute>;
      c.execute = (async (stmt: unknown, args?: unknown) => {
        const a = typeof stmt === "string" ? args : (stmt as { args?: unknown }).args;
        if (failNextArg && Array.isArray(a) && a[0] === failNextArg) {
          failNextArg = null;
          throw new Error("lane70713: injected store failure");
        }
        return execute(stmt, args);
      }) as typeof c.execute;
      return c;
    },
  };
});

import { ledgerAdd } from "@/lib/db";
import { CALIBRATION, libraryTracksRows } from "@/lib/read-costs";
import { ownerStore } from "./owner-store";
import { q, store } from "./lane8111-helpers";

const owner = ownerStore();
const SAVED = 20;

async function ledger(reader: string): Promise<{ calls: number; rows: number }> {
  const r = await q(
    "SELECT coalesce(sum(calls), 0) AS calls, coalesce(sum(modeled_rows), 0) AS rows FROM usage_ledger WHERE reader = ?",
    [reader],
  );
  return { calls: Number(r[0].calls), rows: Number(r[0].rows) };
}

async function chargedSince(reader: string, from: { calls: number; rows: number }) {
  for (let i = 0; i < 100; i++) {
    const now = await ledger(reader);
    if (now.calls > from.calls) return { calls: now.calls - from.calls, rows: now.rows - from.rows };
    await new Promise((r) => setTimeout(r, 20));
  }
  return { calls: 0, rows: 0 };
}

async function charge(): Promise<{ calls: number; rows: number }> {
  const from = await ledger("library_tracks");
  const rows = await owner.getLibraryTracks("nothing", "nothing");
  expect(rows.length).toBe(SAVED);
  return chargedSince("library_tracks", from);
}

const AT_CALIBRATION = { calls: 1, rows: libraryTracksRows(CALIBRATION.libraryMembers, SAVED) };

beforeAll(async () => {
  await owner.getLastSync(); // the open builds the schema
  const stmts: { sql: string; args: (string | number | null)[] }[] = [];
  for (let i = 0; i < SAVED; i++) {
    stmts.push({
      sql: "INSERT INTO tracks (id, name, artist, uri, duration_ms) VALUES (?,?,?,?,?)",
      args: [`s${i}`, `S${i}`, `A${i}`, `spotify:track:s${i}`, 200_000],
    });
    stmts.push({
      sql: "INSERT INTO saved_tracks (track_id, added_at, position) VALUES (?,?,?)",
      args: [`s${i}`, "2026-10-01T00:00:00Z", i],
    });
  }
  stmts.push({ sql: "INSERT INTO meta (key, value) VALUES ('me_id', 'me')", args: [] });
  const c = store();
  await c.batch(stmts, "write");
  c.close();
  await ledgerAdd("lane70713_open", 0);
  // Records members 0. The count is the Liked Songs since lane 72720 (own playlists plus Liked Songs, call 25 C).
  expect(await owner.recomputeUniqueSongCount()).toBe(SAVED);
});

describe("70713: modeledLibraryMembers keeps the calibration default", () => {
  it("control: the recorded members 0 is charged at 0 memberships", async () => {
    expect(await owner.recomputeUniqueSongCount()).toBe(SAVED); // Liked Songs since lane 72720 (call 25 C)
    expect(await charge()).toEqual({ calls: 1, rows: libraryTracksRows(0, SAVED) });
  });
  it("a failed meta read charges the calibration's memberships, not 0", async () => {
    failNextArg = "unique_song_count";
    expect(await charge()).toEqual(AT_CALIBRATION);
    expect(failNextArg).toBeNull();
  });
  it("a negative recorded members keeps the calibration", async () => {
    await q("INSERT OR REPLACE INTO meta (key, value) VALUES ('unique_song_count', ?)", [
      JSON.stringify({ n: 0, seq: null, members: -5 }),
    ]);
    expect(await charge()).toEqual(AT_CALIBRATION);
  });
  it("a members that parses to Infinity (1e999) keeps the calibration", async () => {
    await q("INSERT OR REPLACE INTO meta (key, value) VALUES ('unique_song_count', ?)", [
      '{"n":0,"seq":null,"members":1e999}',
    ]);
    expect(await charge()).toEqual(AT_CALIBRATION);
  });
});
