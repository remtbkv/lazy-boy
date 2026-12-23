// Lane 71801: shared tools for the tests of audit 71800's findings 1-3 (lane 71800's
// out/lane71800-store-plans.test.ts, split one file per finding). They record the statements the REAL
// db.ts sends (the per-database client in globalThis.__lbUserClients is tapped) and ask libSQL for
// their plans on the same throwaway file.
import path from "node:path";
import { createClient, type Client, type InStatement } from "@libsql/client";
import { forUserAt, type PlayRecord, type UserStore } from "@/lib/db";
import { A } from "./isolation/user-dbs";

export type Sent = { sql: string; args: unknown; call: number; kind: string };
const sqlOf = (s: InStatement) => (typeof s === "string" ? s : s.sql);
const argsOf = (s: InStatement) => (typeof s === "string" ? [] : (s.args ?? []));

/** Record every statement db.ts sends to `db` from now on. */
export function tap(db: string): Sent[] {
  const clients = (globalThis as unknown as { __lbUserClients: Map<string, Client> }).__lbUserClients;
  const c = clients.get(db) as Client;
  const sent: Sent[] = [];
  let call = 0;
  const execute = c.execute.bind(c) as (s: InStatement) => ReturnType<Client["execute"]>;
  const batch = c.batch.bind(c);
  (c as { execute: unknown }).execute = (s: InStatement) => {
    sent.push({ sql: sqlOf(s), args: argsOf(s), call: call++, kind: "execute" });
    return execute(s);
  };
  (c as { batch: unknown }).batch = (ss: InStatement[], mode?: Parameters<Client["batch"]>[1]) => {
    const n = call++;
    for (const s of ss) sent.push({ sql: sqlOf(s), args: argsOf(s), call: n, kind: `batch:${mode}:${ss.length}` });
    return batch(ss, mode);
  };
  return sent;
}

export const raw = (dir: string, db: string) =>
  createClient({ url: `file:${path.join(dir, `${db}.db`)}`, intMode: "number" });

/** A store with `real` ruled real plays three minutes apart over 500 songs and `catalog` catalog rows. */
export async function seed(
  dir: string,
  db: string,
  listened: "180000" | "NULL",
  real = 4000,
  catalog = 1000,
): Promise<UserStore> {
  const store = forUserAt(A, db);
  await store.getLastSync(); // the open provisions the file
  const c = raw(dir, db);
  try {
    await c.executeMultiple(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
      INSERT INTO tracks (id, name, artist, uri, duration_ms) SELECT 't' || i, 'song ' || i, 'artist', 'u' || i, 200000 FROM n;
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${catalog})
      INSERT INTO plays (track_id, played_at, context_type, skipped, ctx_orphan)
      SELECT 'b' || i, '2026-05-30T00:00:00.000Z', 'backfill', 0, 0 FROM n;
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${real})
      INSERT INTO plays (track_id, played_at, context_type, skipped, listened_ms, ctx_orphan)
      SELECT 't' || (1 + (i * 7919) % 500), strftime('%Y-%m-%dT%H:%M:%fZ', '2026-06-01', '+' || (i * 3) || ' minutes'),
             'playlist', 0, ${listened}, 0 FROM n;
    `);
  } finally {
    c.close();
  }
  return store;
}

/** A play of song 5 at the tail: minute `m` of Dec 19, 2026, 07:00 UTC, after every seeded play. */
export const tail = (m: number): PlayRecord => ({
  trackId: "t5",
  name: "song 5",
  artist: "artist",
  uri: "u5",
  album: null,
  albumImage: null,
  durationMs: 200000,
  playedAt: new Date(Date.UTC(2026, 11, 19, 7, m)).toISOString(),
  contextType: "playlist",
  contextUri: null,
});

/** EXPLAIN QUERY PLAN of each statement on the same file (after ANALYZE when asked). */
export async function plans(
  dir: string,
  db: string,
  sent: { sql: string; args: unknown; kind?: string }[],
  analyze = false,
): Promise<{ sql: string; kind: string; plan: string[] }[]> {
  const c = raw(dir, db);
  try {
    if (analyze) await c.execute("ANALYZE");
    const out: { sql: string; kind: string; plan: string[] }[] = [];
    for (const s of sent) {
      const r = await c.execute({ sql: `EXPLAIN QUERY PLAN ${s.sql}`, args: s.args as never });
      out.push({ sql: s.sql.replace(/\s+/g, " ").trim(), kind: s.kind ?? "", plan: r.rows.map((x) => String(x.detail)) });
    }
    return out;
  } finally {
    c.close();
  }
}

/** A plan line that visits every row of plays: a table scan, or a whole-index scan with no bound. */
export const scansPlays = (line: string) => /^SCAN (p|q|plays)( USING (COVERING )?INDEX idx_plays_played_at)?$/.test(line);
