// Fixture F1: the P2/P3 lanes' shared known answers (lane 71479's PLAN_LANES.md, "Fixture F1",
// computed twice there: by fixture_f1.py and by src/lib/skip-rule.ts under Node). Created by lane
// 71480 (P2a); later lanes extend it. played_at is the END stamp (C1).
import type { PlayRecord } from "@/lib/db";

export type F1Track = {
  id: string;
  name: string;
  artist: string;
  album: string | null;
  albumImage: string | null;
  durationMs: number | null;
};

export const F1_TRACKS: Record<"tA" | "tB" | "tC" | "tK", F1Track> = {
  tA: { id: "tA", name: "Song A", artist: "Artist 1", album: "Album X", albumImage: "https://i.scdn.co/image/a", durationMs: 200000 },
  tB: { id: "tB", name: "Song B", artist: "Artist 2", album: "Album Y", albumImage: "https://i.scdn.co/image/b", durationMs: 180000 },
  tC: { id: "tC", name: "Song C", artist: "Artist 1", album: "Album X", albumImage: "https://i.scdn.co/image/a", durationMs: null },
  tK: { id: "tK", name: "Song K", artist: "Artist 3", album: null, albumImage: null, durationMs: 240000 },
};

export type F1Label = "p1" | "p2" | "p3" | "p4" | "p5" | "p6" | "p7";

/** The real plays, in timeline order, with the stored values the write path must end with. */
export const F1_PLAYS: { label: F1Label; track: "tA" | "tB" | "tC"; playedAt: string; skipped: 0 | 1; listenedMs: number }[] = [
  { label: "p1", track: "tA", playedAt: "2026-10-31T23:50:00.000Z", skipped: 0, listenedMs: 200000 },
  { label: "p2", track: "tB", playedAt: "2026-10-31T23:53:00.000Z", skipped: 0, listenedMs: 180000 },
  { label: "p3", track: "tA", playedAt: "2026-11-01T00:00:30.000Z", skipped: 0, listenedMs: 200000 },
  { label: "p4", track: "tB", playedAt: "2026-11-01T00:01:00.000Z", skipped: 1, listenedMs: 30000 },
  // tC's duration is unknown: the 10-min fallback.
  { label: "p5", track: "tC", playedAt: "2026-11-01T00:12:00.000Z", skipped: 0, listenedMs: 600000 },
  { label: "p6", track: "tA", playedAt: "2026-11-15T10:00:00.000Z", skipped: 0, listenedMs: 200000 },
  // Ran 3 s, under LISTEN_MIN_MS.
  { label: "p7", track: "tA", playedAt: "2026-11-15T10:00:03.000Z", skipped: 1, listenedMs: 0 },
];

/** k1: the catalog row (context_type 'backfill'), as scripts/backfill-scan.mjs writes it. */
export const F1_CATALOG = { track: "tK" as const, playedAt: "2026-05-30T00:00:00.000Z" };

export const F1_ALLTIME = { plays: 5, uniqueTracks: 3, durationMs: 1380000, since: "2026-10-31T23:50:00.000Z" };

export const f1Play = (label: F1Label): (typeof F1_PLAYS)[number] => {
  const p = F1_PLAYS.find((x) => x.label === label);
  if (!p) throw new Error(`no F1 play ${label}`);
  return p;
};

/** A play as the harvest hands it to recordPlays. */
export function f1Record(label: F1Label): PlayRecord {
  const p = f1Play(label);
  const t = F1_TRACKS[p.track];
  return {
    trackId: t.id,
    name: t.name,
    artist: t.artist,
    uri: `spotify:track:${t.id}`,
    album: t.album,
    albumImage: t.albumImage,
    durationMs: t.durationMs,
    playedAt: p.playedAt,
    contextType: null,
    contextUri: null,
  };
}

/** The catalog row's two statements: tK's track row (the library scan's row, which
 *  scripts/backfill-scan.mjs only reads), then the sentinel play exactly as backfill-scan.mjs
 *  inserts it (ctx_orphan 0, no verdict written). */
export function f1CatalogSql(): { sql: string; args: (string | number | null)[] }[] {
  const t = F1_TRACKS.tK;
  return [
    {
      sql: `INSERT OR IGNORE INTO tracks (id, name, artist, uri, album, album_image, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: [t.id, t.name, t.artist, `spotify:track:${t.id}`, t.album, t.albumImage, t.durationMs],
    },
    {
      sql: `INSERT OR IGNORE INTO plays (track_id, played_at, context_type, context_uri, ctx_orphan)
            VALUES (?, ?, 'backfill', NULL, 0)`,
      args: [t.id, F1_CATALOG.playedAt],
    },
  ];
}
