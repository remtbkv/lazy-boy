// Lane 71254: bench-reads.mjs modeMain's identity fixture (456280bc, finding 70857-2). The script
// itself reads Rem's data/replica.db from a hard-coded path, so the fixture block is sliced out of
// the script text and run on a throwaway store built from db.ts's CORE_SCHEMA: a copy with no
// playlist_tracks row joined to tracks must stop with the error naming them, not a TypeError.
// Landed by lane 71285 for finding 71254-3 (the guard and its ORDER BY were in no test).
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient, type Client } from "@libsql/client";
import { afterAll, describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "..");
const scratch = mkdtempSync(path.join(tmpdir(), "lb71254-br-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type Fixture = (local: Client) => Promise<Record<string, unknown>>;

async function loadFixture(): Promise<Fixture> {
  const src = readFileSync(path.join(root, "scripts/bench-reads.mjs"), "utf8");
  const start = src.indexOf("  const fx = (");
  const end = src.indexOf("  const IDENT_ARGS");
  if (start < 0 || end < 0) throw new Error("bench-reads.mjs: fixture block markers not found");
  const file = path.join(scratch, "fixture.mjs");
  writeFileSync(file, `export async function fixture(local) {\n  const out = {};\n${src.slice(start, end)}  return out.fixture;\n}\n`);
  return ((await import(/* @vite-ignore */ file)) as { fixture: Fixture }).fixture;
}

async function store(name: string, rows: string[]): Promise<Client> {
  const core = readFileSync(path.join(root, "src/lib/db.ts"), "utf8").match(/const CORE_SCHEMA = `([\s\S]*?)`;/)![1];
  const c = createClient({ url: `file:${path.join(scratch, name)}`, intMode: "number" });
  await c.executeMultiple(core);
  if (rows.length) await c.batch(rows, "write");
  return c;
}

describe("lane 71254: bench-reads' fixture guard", () => {
  it("control: the most-referenced playlist track and its lower-cased identity", async () => {
    const fixture = await loadFixture();
    const c = await store("lib.db", [
      "INSERT INTO tracks (id, name, artist, uri) VALUES ('t1', 'Hurt', 'Nine Inch Nails', 'u1'), ('t2', 'Song X', 'Artist', 'u2')",
      "INSERT INTO playlist_tracks (playlist_id, position, track_id) VALUES ('p1', 0, 't1'), ('p1', 1, 't2'), ('p2', 0, 't1')",
    ]);
    expect(await fixture(c)).toEqual({
      trackId: "t1",
      playlistTracksRowsForTrackId: 2,
      artistLower: "nine inch nails",
      nameLower: "hurt",
    });
    c.close();
  });

  it("no playlist_tracks row joined to tracks: the error names them", async () => {
    const fixture = await loadFixture();
    const c = await store("empty.db", ["INSERT INTO playlist_tracks (playlist_id, position, track_id) VALUES ('p1', 0, 'gone')"]);
    await expect(fixture(c)).rejects.toThrow(/^the replica copy has no playlist_tracks rows joined to tracks/);
    c.close();
  });
});
