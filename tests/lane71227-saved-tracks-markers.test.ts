// Lane 71227 kill test for storeSavedTracks' two marker promises (src/lib/db.ts):
//   :788-789 library_seq is "bumped by the LIBRARY WRITES — ... saved_tracks, ... — and by nothing
//   else", and :3022-3024 "only the saved_tracks/tracks writes above feed a cached read, so a diff
//   that came back empty writes the three stamps below and announces nothing."
// Neither was held: `if (stmts.length > 0) stmts.push(writeSeqStmt(), librarySeqStmt());` without
// its guard (M12), or without `librarySeqStmt()` (M13), passed the whole vitest suite. Under M13 a
// newly liked song stays out of the library search payload until its cache entry lapses; under
// M12 every unchanged Liked re-read re-keys both payload versions.
// Real db.ts over tests/setup.ts's throwaway SQLite file; no Spotify.
// Landed by lane 71281 for finding 71227-1.
import { createClient } from "@libsql/client";
import { describe, expect, it } from "vitest";
import type { Track } from "@/lib/spotify/types";
import { ownerStore } from "./owner-store";

const song = (id: string, addedAt: string): Track => ({
  id,
  title: `song ${id}`,
  artist: "artist 71227",
  uri: `spotify:track:${id}`,
  durationMs: 1000,
  addedAt,
});

async function writeSeq(): Promise<string | null> {
  const c = createClient({ url: process.env.TURSO_DATABASE_URL as string });
  const r = await c.execute("SELECT value FROM meta WHERE key = 'write_seq'");
  c.close();
  return r.rows[0] ? String(r.rows[0].value) : null;
}

describe("71227: storeSavedTracks announces a Liked change on both markers, and an unchanged list on neither", () => {
  it("a new like moves library_seq and write_seq; the same list stored again moves neither", async () => {
    const s = ownerStore();
    const lib0 = await s.getLibraryIndexVersion();
    const ws0 = await writeSeq();
    const liked = [song("k71227a", "2026-12-17T10:00:00Z")];
    await s.storeSavedTracks(liked);
    const lib1 = await s.getLibraryIndexVersion();
    const ws1 = await writeSeq();
    await s.storeSavedTracks(liked);
    const lib2 = await s.getLibraryIndexVersion();
    const ws2 = await writeSeq();
    console.log(`[71227] library_seq ${lib0} -> ${lib1} -> ${lib2}, write_seq ${ws0} -> ${ws1} -> ${ws2}`);
    expect(lib1).not.toBe(lib0);
    expect(ws1).not.toBe(ws0);
    expect(lib2).toBe(lib1);
    expect(ws2).toBe(ws1);
  });
});
