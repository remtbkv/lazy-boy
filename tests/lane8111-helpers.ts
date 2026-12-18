// Lane 8095 helpers: run the offline store scripts as child processes against this file's
// throwaway store (tests/setup.ts), with an environment built here from nothing — PATH, a
// scratch HOME, OWNER_UID and (for the scripts without --db) the scratch file's URL. No
// inherited variable reaches the child, so no store URL or token can.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { afterAll } from "vitest";
import { type PlayRecord } from "@/lib/db";
import { ownerUid } from "./owner-store";

export const DB = process.env.TURSO_DATABASE_URL!;
if (!DB.startsWith("file:")) throw new Error(`lane 8095 tests run on a file store only, got ${DB}`);
export const scratch = mkdtempSync(path.join(tmpdir(), "lb8095-"));
// Removed after the importing file's tests (finding 71003-1).
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const root = path.resolve(__dirname, "..");

export function childEnv(): Record<string, string> {
  return { PATH: process.env.PATH!, HOME: scratch, OWNER_UID: ownerUid(), TURSO_DATABASE_URL: DB, VERIFY_RECHECK_MS: "0" };
}

/** Run a script; `--user` always, `--db` for the two importers. Returns status + output. */
export function runScript(script: string, args: string[], { db = true } = {}) {
  const argv = [path.join(root, "scripts", script), ...args, "--user", ownerUid(), ...(db ? ["--db", DB] : [])];
  const r = spawnSync(process.execPath, argv, { cwd: root, encoding: "utf8", env: childEnv() as NodeJS.ProcessEnv });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

export const store = () => createClient({ url: DB, intMode: "number" });

export async function q(sql: string, args: (string | number | null)[] = []) {
  const c = store();
  const res = await c.execute({ sql, args });
  c.close();
  return res.rows.map((r) => ({ ...r })) as Record<string, unknown>[];
}

export async function skippedAt(playedAt: string, trackId?: string): Promise<number | null | undefined> {
  const rows = await q(
    `SELECT skipped FROM plays WHERE played_at = ?${trackId ? " AND track_id = ?" : ""}`,
    trackId ? [playedAt, trackId] : [playedAt],
  );
  return rows[0] ? (rows[0].skipped as number | null) : undefined;
}

export function play(trackId: string, playedAt: string, durationMs: number | null = 180_000): PlayRecord {
  return {
    trackId,
    name: `Song ${trackId}`,
    artist: "Artist",
    uri: `spotify:track:${trackId}`,
    album: null,
    albumImage: null,
    durationMs,
    playedAt,
    contextType: null,
    contextUri: null,
  };
}

/** An Extended Streaming History row: `ts` is the stream's END, second resolution. */
export function exportRow(trackId: string, ts: string, msPlayed = 120_000) {
  return {
    ts,
    ms_played: msPlayed,
    master_metadata_track_name: `Song ${trackId}`,
    master_metadata_album_artist_name: "Artist",
    master_metadata_album_album_name: "Album",
    spotify_track_uri: `spotify:track:${trackId}`,
    spotify_episode_uri: null,
  };
}

export function writeExport(name: string, rows: unknown[]): string {
  const dir = path.join(scratch, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "Streaming_History_Audio_2026_0.json"), JSON.stringify(rows));
  return dir;
}

/** A recently-played item as the backstop recorder stores it (Spotify's API shape). */
export function captured(trackId: string, playedAt: string, durationMs = 300_000) {
  return JSON.stringify({
    played_at: playedAt,
    track: {
      id: trackId,
      name: `Song ${trackId}`,
      uri: `spotify:track:${trackId}`,
      type: "track",
      duration_ms: durationMs,
      artists: [{ name: "Artist" }],
      album: { name: "Album", images: [] },
    },
    context: null,
  });
}

export function writeDump(name: string, lines: string[]): string {
  const f = path.join(scratch, name);
  writeFileSync(f, lines.join("\n"));
  return f;
}

/** verify-derived's one line for a check, e.g. "skipped  OK  12 plays agree ...". */
export function verifyLine(out: string, name: string): string {
  const lines = out.split("\n").filter((l) => l.startsWith(name.padEnd(17)) && !l.includes("re-checking"));
  return lines[lines.length - 1] ?? "";
}
