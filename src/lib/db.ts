// Listen-history store. A personal record of which tracks were played, how often,
// when, and from where. Data comes from Spotify /me/player/recently-played, synced
// on demand. Backed by libSQL so it persists on Vercel's serverless runtime, and falls back to
// a local SQLite file in dev when TURSO_DATABASE_URL is unset.
//
// A DATABASE PER USER (multi-user PLAN §4, §6.2 layer 3). A user's data is reached only through
// forUser(uid) (bottom of this file): every per-user function here takes that user's database
// as its first argument and none is exported, so nothing at module level can run against "the"
// database. Each user database is opened by one factory and one URL rule, and its first open in
// a process checks the database's `owner_uid` and schema version ("Clients" below). Rem's
// database, `lazyboy`, is TURSO_DATABASE_URL. The telemetry client (TELEMETRY_DATABASE_URL)
// carries the six telemetry tables — api_log, client_metrics, usage_ledger, cpu_meter,
// budget_days, budget_db_days — for everyone, the api_log, client_metrics, cpu_meter and
// budget_db_days rows tagged with their user (usage_ledger and budget_days rows carry none, nor
// budget_db_days's lazyboy-app row); a user path never awaits it. With TELEMETRY_DATABASE_URL unset, or
// equal to Rem's URL, the log tables sit in Rem's database (docs/STORE_MIGRATION.md).
import "server-only";
import { afterResponse } from "@/lib/after-response";
import { cache } from "react";
import path from "node:path";
import fs from "node:fs";
import {
  createClient,
  type Client,
  type InStatement,
  type ResultSet,
  type Row,
  type TransactionMode,
} from "@libsql/client";
import { getAppMeta, setAppMeta } from "@/lib/app-db";
import { newUid, type Uid } from "@/lib/identity";
import { reportIsolation, SERVER_ONLY_EVENTS } from "@/lib/isolation";
import { userCache } from "@/lib/user-cache";
import type { Track } from "@/lib/spotify/types";
import { BACKUP_PREFIX, cleanedName } from "@/lib/clean/names";
import {
  isSkip,
  listenedMs,
  playedAtConvention,
  type AllTimeStats,
} from "@/lib/skip-rule";
import type { ProbeState } from "@/lib/harvest-policy";
import { likedDiff, type LikedFill, type LikedRow } from "@/lib/liked-diff";
import { makeStoreFetch } from "@/lib/store-fetch";
import {
  addDays,
  canonicalZone,
  dayOf,
  dayStartSec,
  MAX_RUN_S,
  playStartOf,
  startBackSec,
  todayIn,
  zoneOffsetAt,
  type DayZone,
} from "@/lib/play-day";
import { HISTORY_INDEX_SHAPE, HISTORY_SEGMENT_SHAPE, LIBRARY_INDEX_SHAPE } from "@/lib/search-shape";
import {
  SEGMENT_CATALOG,
  isSegmentKey,
  type HistoryManifest,
  type HistorySegment,
  type SegmentPlay,
} from "@/lib/history-segments";
import { isMode, type Mode } from "@/lib/budget/modes";
import type { MeterSample } from "@/lib/budget/meter";
import { deferTelemetry } from "@/lib/budget/telemetry-queue";
import type { DbReading } from "@/lib/budget/db-usage";
import {
  CALIBRATION,
  STEADY_SYNC_TICK_ROWS,
  allTimeListRebuildRows,
  allTimeRecomputeRows,
  contextsFullPassRows,
  dailyStatsRows,
  dayPlaysRows,
  historyPayloadRebuildRows,
  historySegmentRebuildRows,
  landedSyncTickRows,
  libraryPayloadRebuildRows,
  libraryTracksRows,
  orphanFullPassRows,
  orphanPurgePassRows,
  playlistRewriteRows,
  playsRowCountRows,
  searchHistoryLikeRows,
  uniqueSongCountRows,
} from "@/lib/read-costs";
import {
  tracksNeedingWrite,
  playKey,
  newPlays,
  diffPositions,
  diffPlaylistList,
  identityChanges,
  durationArrivals,
  type PlaylistListRow,
  type TrackFields,
} from "@/lib/store-diff";

// ── Query conventions (remote stores — round trips and plan choice both matter) ──
// Every read and every write of a user's data goes through that user's database (u.client());
// the telemetry tables go through getTelemetryClient(), and no statement or batch mixes the two (the meter's core
// fence, ops/zenbook-meter, and its test hold the telemetry side to that). There is no second
// reader of the core data: the libSQL
// embedded replica that used to serve scanning reads was switched off in production on
// 2026-08-03 and deleted on 2026-08-11 (git history holds the code; docs/GOTCHAS.md keeps the
// post-mortem of why it could not work on serverless).
// The figures below are medians (min–max), n=15×2 interleaved / n=9 local, 2026-08-01,
// scripts/bench-reads.mjs — measured against TURSO CLOUD in August, against the database the
// store left on 2026-08-08. The self-hosted sqld it moved to then answered the same scanning
// reads 5-8× faster and metered nothing (docs/quota-forensic/BRIDGE.md); since 2026-10-16 the
// app's data is on Turso again, in the `lazyboy` database, so read them as the SHAPE of the
// cost, not as current constants. Follow these when adding queries:
//  • A scan is still the expensive kind of read, so no render path does one. Home reads a
//    materialized payload out of `meta` ("The Home payload"), and the day list + search filter
//    a payload the browser already holds ("The client-side search payloads"). A new render-path
//    read should join one of those rather than add a scan.
//  • Song-identity equality lookups — `WHERE lower(t.artist) = ?` (optionally `AND
//    lower(t.name) = ?`) — keep an INNER JOIN so the planner uses idx_tracks_artist_name:
//    INNER 22-24ms vs LEFT 82-510ms (max 3,475ms) remote, 0.045ms vs 5.6ms local.
//    Reproduced in both replicates; this one is a real rule.
//  • LEFT vs INNER on the plays-driven joins is measured INDISTINGUISHABLE, rows identical:
//    dailyStats window 66/104ms LEFT vs 68/47ms INNER; history search 71/57 vs 70/56.
//    LEFT stays the default style here — but it is no longer a performance rule.
//  • Cache whole-table aggregates in `meta` and recompute on write, not on read
//    (`unique_song_count`, `alltime_stats`; per-day stats fetch only their window): a live
//    recompute costs 0.2-3.4s against a remote store vs a ~20ms meta read. Every cached
//    derived value must be covered by scripts/verify-derived.mjs.
//  • A write that changed a table any cached read serves must BUMP THE WRITE MARKER in the
//    same batch (writeSeqStmt(); the marker note below owns the bump-or-not rule) and end with
//    dropWriteSeqCache(). Serial reads stack linearly — ~20ms each against Turso (a single-key
//    meta read cost the same as `SELECT 1`), 3 serial meta reads 65-72ms vs 23-26ms for the
//    same 3 via Promise.all, and the funnel's round trip is larger still — so dedupe or
//    parallelize them.
//  • NEVER encode a single-session timing against the remote store as a rule. State median
//    (min–max), n and date, and re-measure before trusting it. This file's own history is the
//    cautionary tale: three of the rules it used to state did not reproduce.

export type PlayRecord = {
  trackId: string;
  name: string;
  artist: string;
  uri: string;
  album: string | null;
  albumImage: string | null;
  durationMs: number | null;
  playedAt: string; // ISO timestamp from Spotify
  contextType: string | null; // "playlist" | "album" | "artist" | null
  contextUri: string | null;
};

// `name: null` is a negative cache — the context is known-unresolvable (403/404), so it
// stops being re-fetched every sync; displays fall back to the type via COALESCE.
export type ContextRecord = { uri: string; name: string | null; type: string };

export type TrackStats = {
  id: string;
  name: string;
  artist: string;
  uri: string;
  album: string | null;
  albumImage: string | null;
  durationMs: number | null;
  plays: number;
  lastPlayed: string;
  firstPlayed: string;
  source: string | null; // where it was played from on the MOST RECENT play
  /** plays.listened_ms, on searchHistory's empty-query rows only (the refresh delta, lane 71486); null while the
   *  play is not yet ruled. */
  listenedMs?: number | null;
};

export type DayStats = {
  day: string; // YYYY-MM-DD in the user's local zone, the day its plays started (lib/play-day.ts)
  plays: number;
  uniqueTracks: number;
  durationMs: number;
};

// ── Clients: one factory, a database per user, the telemetry store ──────────────────────────
// Multi-user PLAN §4.2, §4.5, §6.2 layer 3. Every client is built by makeStoreClient, so each
// one rides makeStoreFetch (the gzip pin and the retry ladder two production incidents bought).
//
// A user's database is named by its `db_name` and reached through ONE rule, storeUrlFor():
// Rem's database, `lazyboy`, is TURSO_DATABASE_URL (the local file in dev and tests); every
// other name comes from STORE_URL_TEMPLATE with `{db}` replaced. No template, no URL: the
// open throws, and nothing ever falls back to Rem's URL. Which `db_name` a uid has is not
// decided here: the users row says, read by the identity read and the claim (forUser below).
//
// The first use of a database for a uid in this process reads its four `meta` keys in ONE
// statement, sent in the same batch as the request's first read (whose result is used only
// once the owner matches), or ahead of a first write. The verdict is cached per
// (uid, db_name), so a second uid mapped to a database already open is checked again:
//   - `owner_uid` not the uid → refused, and an isolation event recorded;
//   - `min_reader` above this code's schema version → refused ("updating"): a rebuild ran
//     that this build cannot read;
//   - `schema_version` behind by additive steps → applied, but only by production code
//     (VERCEL_ENV=production) or on a local file; a dev server, a test or a script pointed
//     at a remote database refuses, so a branch's schema never reaches Rem's database first;
//   - a local file with none of the keys (dev's data/listens.db, a test's throwaway file) is
//     provisioned for the uid that opens it, unless its min_reader already refuses it; a
//     remote database without them is refused (scripts/phase1-meta-keys.mjs writes them
//     into Rem's). The open raises schema_version and never lowers it.
// `store_epoch` is a random value written at provisioning (and by a restore); it goes into
// every user cache key and both search ETags, so a restored database cannot meet entries
// cached under the versions it re-issues.
const PRIMARY_DB = "lazyboy";
// Local-file fallback for dev; production points at the store via env.
const FILE_URL = `file:${path.join(process.cwd(), "data", "listens.db")}`;
const url = process.env.TURSO_DATABASE_URL || FILE_URL;
const authToken = process.env.TURSO_AUTH_TOKEN;
// The telemetry store: api_log, client_metrics, usage_ledger, cpu_meter, budget_days, budget_db_days
// (docs/STORE_MIGRATION.md §5).
// Unset, or the same URL as Rem's database, means ONE store: the log tables sit beside Rem's
// data, as they did before the split (tests, dev).
const telemetryUrl = process.env.TELEMETRY_DATABASE_URL;
const telemetryAuthToken = process.env.TELEMETRY_AUTH_TOKEN;
const separateTelemetry = !!telemetryUrl && telemetryUrl !== url;

/** db_name → URL, the one rule (see the section note). */
function storeUrlFor(dbName: string): string {
  if (dbName === PRIMARY_DB) return url;
  const template = process.env.STORE_URL_TEMPLATE;
  if (!template || !template.includes("{db}")) {
    throw new Error(`no URL for database ${dbName}: STORE_URL_TEMPLATE is unset or has no {db}`);
  }
  return template.replaceAll("{db}", dbName);
}

// Every store query rides this fetch: it forces gzip (brotli on the Zenbook's CPU cost the
// history payload 26 SECONDS) and owns the retry ladder. store-fetch.ts holds the whole
// story and the measurements.
const retryingFetch = makeStoreFetch();
// The telemetry store's: one attempt, 4 s. The core ladder (3 × 15 s) would hold a log write
// for 45 s against a frozen host, and a log row is not worth a retry.
const telemetryFetch = makeStoreFetch(fetch, { attempts: 1, attemptTimeoutMs: 4_000 });

function makeStoreClient(u: string, token: string | undefined, f: typeof fetch): Client {
  if (u.startsWith("file:")) {
    fs.mkdirSync(path.dirname(u.slice("file:".length)), { recursive: true });
  }
  return createClient({ url: u, authToken: token, intMode: "number", fetch: f });
}

// Per process, kept on globalThis so a dev server's module reloads share them: one client per
// db_name, the owner verdict per (uid, db_name), and the telemetry client.
type Opened = { epoch: string };
type StoreGlobals = {
  __lbUserClients?: Map<string, Client>;
  __lbUserDbNames?: Map<string, string>;
  __lbOpened?: Map<string, Opened>;
  __lbSchemaRuns?: Map<string, Promise<void>>;
  __lbTelemetry?: Map<"telemetry", Promise<Client>>;
  __lbBudgetMode?: { at: number; mode: Mode | null };
};
const g = globalThis as unknown as StoreGlobals;
const userClients = (): Map<string, Client> => (g.__lbUserClients ??= new Map());
// uid → db_name, as the last identity read or claim in this process named it (forUser below).
const userDbNames = (): Map<string, string> => (g.__lbUserDbNames ??= new Map());
const openedDbs = (): Map<string, Opened> => (g.__lbOpened ??= new Map());
// One schema run (steps or provisioning) per database at a time in a process: two first
// requests racing the same ALTER would fail the second ("duplicate column").
const schemaRuns = (): Map<string, Promise<void>> => (g.__lbSchemaRuns ??= new Map());
const openKey = (uid: Uid, dbName: string) => `${uid} ${dbName}`;

function rawUserClient(dbName: string): Client {
  const clients = userClients();
  let c = clients.get(dbName);
  if (!c) {
    c = makeStoreClient(storeUrlFor(dbName), authToken, retryingFetch);
    clients.set(dbName, c);
  }
  return c;
}

/** The six telemetry tables (api_log, client_metrics, usage_ledger, cpu_meter, budget_days,
 *  budget_db_days, lane 71738 row 6),
 *  and nothing else. A user path never awaits this client: its calls
 *  are fired with `void` (or after the response, /api/metrics), and its fetch gives up after
 *  one 4 s attempt, so a frozen telemetry host costs a log row, never a page. */
function getTelemetryClient(): Promise<Client> {
  const m = (g.__lbTelemetry ??= new Map());
  const cached = m.get("telemetry");
  if (cached) return cached;
  const p = initTelemetry();
  m.set("telemetry", p);
  // If init fails (a transient network blip on first use), drop the cached rejection so the
  // next call retries — otherwise every log write in this process fails until a restart.
  p.catch(() => {
    if (m.get("telemetry") === p) m.delete("telemetry");
  });
  return p;
}

async function initTelemetry(): Promise<Client> {
  const client = separateTelemetry
    ? makeStoreClient(telemetryUrl, telemetryAuthToken, telemetryFetch)
    : makeStoreClient(url, authToken, retryingFetch);
  // Sharing Rem's database, the log tables' DDL is a schema step on it, and only production code
  // or a local file may apply one (the versioned open's rule, mayApplySchema).
  if (separateTelemetry || mayApplySchema(url)) {
    await client.executeMultiple(TELEMETRY_SCHEMA);
    await migrateTelemetry(client);
  }
  return client;
}

/** What the per-user functions below are handed: whose database, and its two accessors. */
type UserDb = {
  readonly uid: Uid;
  readonly dbName: string;
  client(): Promise<StoreClient>;
  /** The database's `store_epoch`, from the open's verdict. */
  epoch(): Promise<string>;
};

/** The statements a per-user function may run: the open's guard sits in front of both. */
export type StoreClient = {
  execute(stmt: InStatement): Promise<ResultSet>;
  batch(stmts: InStatement[], mode?: TransactionMode): Promise<ResultSet[]>;
};

/** Refused at open: the database belongs to someone else, needs a newer build, is behind a
 *  schema step this process may not apply, or was never provisioned. */
export class StoreRefusedError extends Error {
  constructor(
    readonly code: "owner-mismatch" | "too-new" | "schema-behind" | "unprovisioned",
    message: string,
  ) {
    super(message);
    this.name = "StoreRefusedError";
  }
}

/** This code's user-database schema, as additive or rebuild steps. Version 1 is the schema
 *  every database had before versions existed: CORE_SCHEMA and migrateCore, all idempotent
 *  and additive. A new additive step appends here with the next version; a rebuild also
 *  raises MIN_READER_WRITTEN, so the previous build refuses the database instead of
 *  misreading it (PLAN §4.5 item 6). Version 2 adds plays.listened_ms (P2, migrateListenedMs).
 *  Version 3 adds idx_plays_catalog (P3, finding 71488-1, migrateCatalogIndex). Version 4 adds
 *  playlists.is_public (friends, migratePlaylistPublic). */
export const USER_SCHEMA_VERSION = 4;
const MIN_READER_WRITTEN = 1;
const USER_SCHEMA: { version: number; kind: "additive" | "rebuild"; apply(c: Client): Promise<void> }[] = [
  {
    version: 1,
    kind: "additive",
    apply: async (c) => {
      await c.executeMultiple(CORE_SCHEMA);
      await migrateCore(c);
    },
  },
  {
    version: 2,
    kind: "additive",
    apply: (c) => migrateListenedMs(c),
  },
  {
    version: 3,
    kind: "additive",
    apply: (c) => migrateCatalogIndex(c),
  },
  {
    version: 4,
    kind: "additive",
    apply: (c) => migratePlaylistPublic(c),
  },
];

const OPEN_KEYS = ["owner_uid", "schema_version", "min_reader", "store_epoch"] as const;
type OpenKeys = Partial<Record<(typeof OPEN_KEYS)[number], string>>;
const OPEN_READ: InStatement = {
  sql: `SELECT key, value FROM meta
        WHERE key IN ('owner_uid', 'schema_version', 'min_reader', 'store_epoch')`,
  args: [],
};

/** Who may apply an additive step: production code, or anyone on a local file (dev's own
 *  databases, the tests'). Everything else waits for the production deploy. */
export function mayApplySchema(dbUrl: string, env: Record<string, string | undefined> = process.env): boolean {
  return env.VERCEL_ENV === "production" || dbUrl.startsWith("file:");
}

export type OpenVerdict =
  | { kind: "open"; epoch: string }
  | { kind: "apply"; from: number }
  | { kind: "provision" }
  | { kind: "refuse"; code: StoreRefusedError["code"]; message: string };

/** The open's decision over a database's four keys (pure; the rules in the section note). */
export function openVerdict(
  keys: OpenKeys,
  uid: string,
  opts: { local: boolean; mayApply: boolean; codeVersion?: number },
): OpenVerdict {
  const code = opts.codeVersion ?? USER_SCHEMA_VERSION;
  if (keys.owner_uid !== undefined && keys.owner_uid !== uid) {
    return { kind: "refuse", code: "owner-mismatch", message: "this database belongs to another user" };
  }
  // Before provisioning, so a database a rebuild put ahead of this code is written nothing.
  const minReader = Number(keys.min_reader ?? "0") || 0;
  if (minReader > code) {
    return { kind: "refuse", code: "too-new", message: `updating: the database needs schema ${minReader}` };
  }
  if (keys.owner_uid === undefined || keys.store_epoch === undefined) {
    return opts.local
      ? { kind: "provision" }
      : { kind: "refuse", code: "unprovisioned", message: "the database has no owner_uid or store_epoch" };
  }
  const version = Number(keys.schema_version ?? "0") || 0;
  // A rebuild is the migrate script's (PLAN §4.5 items 3 and 5), never request code's, except
  // on a local file.
  if (version < code && !opts.local && USER_SCHEMA.some((s) => s.kind === "rebuild" && s.version > version && s.version <= code)) {
    return {
      kind: "refuse",
      code: "schema-behind",
      message: `the database is at schema ${version}; a rebuild step waits for the migrate script`,
    };
  }
  if (version < code) {
    return opts.mayApply
      ? { kind: "apply", from: version }
      : {
          kind: "refuse",
          code: "schema-behind",
          message: `the database is at schema ${version}; it waits for the production deploy`,
        };
  }
  return { kind: "open", epoch: keys.store_epoch };
}

function openKeysOf(rs: ResultSet): OpenKeys {
  const out: OpenKeys = {};
  for (const r of rs.rows) {
    const k = String(r.key) as (typeof OPEN_KEYS)[number];
    if ((OPEN_KEYS as readonly string[]).includes(k)) out[k] = String(r.value);
  }
  return out;
}

/** Raise a numeric meta key, never lower it: a database ahead of this code keeps its version
 *  (PLAN §4.5 item 3, a rolled-back build keeps working). */
const metaUpsert = (key: string, value: string): InStatement => ({
  sql: `INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value
        WHERE CAST(meta.value AS INTEGER) < CAST(excluded.value AS INTEGER)`,
  args: [key, value],
});

/** A random store epoch: 12 base32 characters, like a uid. */
function newStoreEpoch(): string {
  return newUid();
}

/** Act on the verdict for (uid, db_name). Returns whether a schema step or provisioning ran,
 *  so a read sent with the open is re-run against the new schema. Throws StoreRefusedError. */
async function settleOpen(uid: Uid, dbName: string, c: Client, keys: OpenKeys | null): Promise<boolean> {
  const dbUrl = storeUrlFor(dbName);
  const local = dbUrl.startsWith("file:");
  const verdict: OpenVerdict = keys
    ? openVerdict(keys, uid, { local, mayApply: mayApplySchema(dbUrl) })
    : local
      ? { kind: "provision" }
      : { kind: "refuse", code: "unprovisioned", message: "the database has no meta table" };
  if (verdict.kind === "open") {
    openedDbs().set(openKey(uid, dbName), { epoch: verdict.epoch });
    return false;
  }
  if (verdict.kind === "refuse") {
    if (verdict.code === "owner-mismatch") await reportIsolation("owner-mismatch", uid);
    // A friend's database is named after their uid (lb-u-<uid>), which /privacy keeps out of the
    // server log (lane 71727 row 1): the name prints with the uid masked.
    console.error(`[store] refused ${dbName.split(uid).join("<uid>")}: ${verdict.message}`);
    throw new StoreRefusedError(verdict.code, verdict.message);
  }
  const from = verdict.kind === "apply" ? verdict.from : Number(keys?.schema_version ?? "0") || 0;
  const runs = schemaRuns();
  let run = runs.get(dbName);
  if (!run) {
    run = (async () => {
      const pending = USER_SCHEMA.filter((step) => step.version > from);
      for (const step of pending) await step.apply(c);
      // A rebuild raises min_reader (never lowers it), before schema_version, so the previous
      // build refuses the database even if the run stops between the two.
      if (pending.some((step) => step.kind === "rebuild")) {
        await c.execute({
          sql: `INSERT INTO meta (key, value) VALUES ('min_reader', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value
                WHERE CAST(meta.value AS INTEGER) < CAST(excluded.value AS INTEGER)`,
          args: [String(MIN_READER_WRITTEN)],
        });
      }
      if (verdict.kind === "provision") {
        // A local file: claim it for this uid unless someone already has, then fill what is
        // missing.
        await c.batch(
          [
            { sql: `INSERT INTO meta (key, value) VALUES ('owner_uid', ?) ON CONFLICT(key) DO NOTHING`, args: [uid] },
            { sql: `INSERT INTO meta (key, value) VALUES ('store_epoch', ?) ON CONFLICT(key) DO NOTHING`, args: [newStoreEpoch()] },
            { sql: `INSERT INTO meta (key, value) VALUES ('min_reader', ?) ON CONFLICT(key) DO NOTHING`, args: [String(MIN_READER_WRITTEN)] },
          ],
          "write",
        );
      }
      await c.execute(metaUpsert("schema_version", String(USER_SCHEMA_VERSION)));
    })().finally(() => runs.delete(dbName));
    runs.set(dbName, run);
  }
  await run;
  // Decide again from what the database now says, with no second chance to provision.
  const after = openVerdict(openKeysOf(await c.execute(OPEN_READ)), uid, { local: false, mayApply: false });
  if (after.kind !== "open") {
    if (after.kind === "refuse" && after.code === "owner-mismatch") await reportIsolation("owner-mismatch", uid);
    throw new StoreRefusedError(after.kind === "refuse" ? after.code : "schema-behind", "the open did not settle");
  }
  openedDbs().set(openKey(uid, dbName), { epoch: after.epoch });
  return true;
}

const isNoMetaTable = (e: unknown) => /no such table:?\s*meta/i.test(String((e as Error)?.message ?? e));

/** The open on its own round trip: before a first write, or when an epoch is needed first. */
async function openAlone(uid: Uid, dbName: string, c: Client): Promise<void> {
  let keys: OpenKeys | null;
  try {
    keys = openKeysOf(await c.execute(OPEN_READ));
  } catch (e) {
    if (!isNoMetaTable(e)) throw e;
    keys = null;
  }
  await settleOpen(uid, dbName, c, keys);
}

// A statement that can only read: the open rides in front of it in one read batch. Anything
// else (a write, a CTE in front of a write) gets the open on its own round trip first.
const isPlainRead = (s: InStatement) => /^\s*SELECT\b/i.test(typeof s === "string" ? s : s.sql);

function guardedClient(uid: Uid, dbName: string): StoreClient {
  const key = openKey(uid, dbName);
  async function firstRead(c: Client, stmts: InStatement[]): Promise<ResultSet[]> {
    let results: ResultSet[];
    try {
      results = await c.batch([OPEN_READ, ...stmts], "read");
    } catch {
      // The batch failed as a whole: no meta table yet, a read of a column a pending schema
      // step adds, or the read itself. The open on its own settles the database (or throws),
      // and the read then runs again (and fails again, if the fault was the read's).
      await openAlone(uid, dbName, c);
      return c.batch(stmts, "read");
    }
    const changed = await settleOpen(uid, dbName, c, openKeysOf(results[0]));
    return changed ? c.batch(stmts, "read") : results.slice(1);
  }
  return {
    async execute(stmt) {
      const c = rawUserClient(dbName);
      if (openedDbs().has(key)) return c.execute(stmt);
      if (isPlainRead(stmt)) return (await firstRead(c, [stmt]))[0];
      await openAlone(uid, dbName, c);
      return c.execute(stmt);
    },
    async batch(stmts, mode) {
      const c = rawUserClient(dbName);
      if (openedDbs().has(key)) return c.batch(stmts, mode);
      if (mode === "read" && stmts.every(isPlainRead)) return firstRead(c, stmts);
      await openAlone(uid, dbName, c);
      return c.batch(stmts, mode);
    },
  };
}

function userDb(uid: Uid, dbName: string): UserDb {
  const client = guardedClient(uid, dbName);
  return {
    uid,
    dbName,
    client: async () => client,
    async epoch() {
      const hit = openedDbs().get(openKey(uid, dbName));
      if (hit) return hit.epoch;
      await openAlone(uid, dbName, rawUserClient(dbName));
      return openedDbs().get(openKey(uid, dbName))!.epoch;
    },
  };
}

const CORE_SCHEMA = `
    CREATE TABLE IF NOT EXISTS tracks (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      artist TEXT NOT NULL,
      uri TEXT NOT NULL,
      album TEXT,
      album_image TEXT,
      duration_ms INTEGER
    );
    CREATE TABLE IF NOT EXISTS plays (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      track_id TEXT NOT NULL,
      played_at TEXT NOT NULL,
      context_type TEXT,
      context_uri TEXT,
      UNIQUE (track_id, played_at)
    );
    CREATE TABLE IF NOT EXISTS contexts (uri TEXT PRIMARY KEY, name TEXT, type TEXT);
    CREATE INDEX IF NOT EXISTS idx_plays_track ON plays (track_id);
    CREATE INDEX IF NOT EXISTS idx_plays_played_at ON plays (played_at);
    -- Song identity is (artist, title), case-insensitive: the listen-history lookups and
    -- Find searches all filter/group on lower(artist)[, lower(name)]. Without this they
    -- scan the whole tracks table on every call.
    CREATE INDEX IF NOT EXISTS idx_tracks_artist_name ON tracks (lower(artist), lower(name));
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS playlists (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      owner_id TEXT,
      image TEXT,
      track_count INTEGER,
      position INTEGER
    );
    CREATE TABLE IF NOT EXISTS playlist_tracks (
      playlist_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      track_id TEXT NOT NULL,
      added_at TEXT,
      PRIMARY KEY (playlist_id, position)
    );
    CREATE INDEX IF NOT EXISTS idx_pltracks_pl ON playlist_tracks (playlist_id);
    -- Find "where does this song/artist live" looks up playlist_tracks BY track_id; without
    -- this the plan degrades from SEARCH-by-index to a full SCAN (local copy, same rows:
    -- 0.032ms indexed vs 0.683ms with the index dropped, n=9, 2026-08-01) — and a scan is
    -- far worse against a remote store, where it was seconds-scale on Turso.
    CREATE INDEX IF NOT EXISTS idx_pltracks_track ON playlist_tracks (track_id);
    CREATE TABLE IF NOT EXISTS saved_tracks (
      track_id TEXT PRIMARY KEY,
      added_at TEXT,
      position INTEGER
    );
`;

const TELEMETRY_SCHEMA = `
    CREATE TABLE IF NOT EXISTS api_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      method TEXT NOT NULL,
      path TEXT NOT NULL,
      status INTEGER NOT NULL,
      retry_after INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_api_log_ts ON api_log (ts);
    CREATE INDEX IF NOT EXISTS idx_api_log_path_ts ON api_log (path, ts);
    -- Per-reader modeled rows-read attribution, one row per (UTC day, reader). See "The
    -- read-cost ledger" near the bottom of this file. The primary key is (day, reader) so
    -- the upsert is an indexed probe and a day's rows are a range seek.
    CREATE TABLE IF NOT EXISTS usage_ledger (
      day TEXT NOT NULL,
      reader TEXT NOT NULL,
      calls INTEGER NOT NULL DEFAULT 0,
      modeled_rows INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, reader)
    );
    -- Append-only client performance log: one row per timing the browser reports. See
    -- "Client performance metrics" at the bottom of this file. Read only by the usage page's
    -- 7-day summary, which filters on ts.
    CREATE TABLE IF NOT EXISTS client_metrics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts TEXT NOT NULL,
      session TEXT,
      page TEXT,
      event TEXT,
      value REAL,
      meta TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_client_metrics_ts ON client_metrics (ts);
    -- The CPU meter (src/lib/budget/request-meter.ts): one row per (UTC day, route, user), each
    -- flush adding its counts. user_id is "-" for no user. steps, harvests and rescans are the
    -- cron tick's work, on its own rows only (user_id "-"); zero elsewhere (migrateTelemetry).
    CREATE TABLE IF NOT EXISTS cpu_meter (
      day TEXT NOT NULL,
      route TEXT NOT NULL,
      user_id TEXT NOT NULL,
      invocations INTEGER NOT NULL DEFAULT 0,
      cpu_us INTEGER NOT NULL DEFAULT 0,
      wall_ms INTEGER NOT NULL DEFAULT 0,
      bytes INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      steps INTEGER NOT NULL DEFAULT 0,
      harvests INTEGER NOT NULL DEFAULT 0,
      rescans INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, route, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_cpu_meter_updated ON cpu_meter (updated_at);
    -- The daily budget record (src/lib/budget/daily.ts): each dimension's month-to-date, its
    -- projection and its mode, for /usage and for the next day's hysteresis.
    CREATE TABLE IF NOT EXISTS budget_days (
      day TEXT NOT NULL,
      dimension TEXT NOT NULL,
      used REAL,
      projected REAL,
      hard_limit REAL NOT NULL,
      mode TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (day, dimension)
    );
    -- The daily reading per database (src/lib/budget/db-usage.ts, lane 71738 row 6): Turso's
    -- rows read and written by each database on one closed UTC day. Counts only. user_id is the
    -- user whose database it is (NULL for the app database), so a deletion and the backups'
    -- admin-only filter treat each row as that user's.
    CREATE TABLE IF NOT EXISTS budget_db_days (
      day TEXT NOT NULL,
      db TEXT NOT NULL,
      user_id TEXT,
      rows_read INTEGER NOT NULL,
      rows_written INTEGER NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (day, db)
    );
`;

async function migrateCore(client: Client): Promise<void> {
  // Migrate older DBs that predate the album/duration columns.
  const info = await client.execute("PRAGMA table_info(tracks)");
  const cols = new Set(info.rows.map((r) => String(r.name)));
  if (!cols.has("album")) await client.execute("ALTER TABLE tracks ADD COLUMN album TEXT");
  if (!cols.has("album_image")) await client.execute("ALTER TABLE tracks ADD COLUMN album_image TEXT");
  if (!cols.has("duration_ms")) await client.execute("ALTER TABLE tracks ADD COLUMN duration_ms INTEGER");
  // checked_at drives the negative-cache re-check (see unresolvedContextUris).
  const ctxInfo = await client.execute("PRAGMA table_info(contexts)");
  const ctxCols = new Set(ctxInfo.rows.map((r) => String(r.name)));
  if (!ctxCols.has("checked_at")) {
    await client.execute("ALTER TABLE contexts ADD COLUMN checked_at TEXT");
  }
  // ctx_orphan caches the playlist-membership verdict per play (see sourceExpr). NULL means
  // "not computed yet" — recomputeOrphanFlags() fills it, and until it does the read falls
  // back to treating the play as non-orphan, which is the same answer for ~91% of plays.
  const playsInfo = await client.execute("PRAGMA table_info(plays)");
  const playsCols = new Set(playsInfo.rows.map((r) => String(r.name)));
  if (!playsCols.has("ctx_orphan")) {
    await client.execute("ALTER TABLE plays ADD COLUMN ctx_orphan INTEGER");
  }
  // plays.skipped: the listened-fraction verdict per play (Rem, 2026-08-16 — a play with
  // less than 40% of the song actually listened is a SKIP: not listed, not counted).
  // NULL = pending: inserted (or re-opened by an out-of-order insert) and not yet ruled;
  // treated as not-skipped until recomputeSkipFlags() rules on it, which the same write does.
  if (!playsCols.has("skipped")) {
    await client.execute("ALTER TABLE plays ADD COLUMN skipped INTEGER");
    // Backfill imports are catalog rows, not listening — verdict them immediately so they
    // never sit in the pending set.
    await client.execute("UPDATE plays SET skipped = 0 WHERE context_type = 'backfill'");
  }
  await client.execute(
    "CREATE INDEX IF NOT EXISTS idx_plays_skip_null ON plays (played_at) WHERE skipped IS NULL",
  );
  // Every orphan recompute, and playedTracksInContext (Resume), select plays BY context_uri;
  // without this they scan the whole plays table.
  await client.execute(
    "CREATE INDEX IF NOT EXISTS idx_plays_context ON plays (context_uri)",
  );
  // recomputeOrphanFlags(u, {newOnly}) filters on `ctx_orphan IS NULL`. Without this partial
  // index that is a full plays scan on every sync tick that lands a play — ~7.2K rows
  // scanned to find the handful of new ones. The index holds only the unverdicted rows
  // (normally ≈0), so the same UPDATE scans just those.
  await client.execute(
    "CREATE INDEX IF NOT EXISTS idx_plays_orphan_null ON plays (id) WHERE ctx_orphan IS NULL",
  );
}

// plays.listened_ms (P2, docs/multi-user/PLAN.md §8.3): the ms each play was listened
// (skip-rule.ts listenedMs), ruled by recomputeSkipFlags from the same predecessor as `skipped`.
// NULL = pending, never zero: a row this step adds the column to, or one a writer that does not
// know the column inserts (an older build, an import script), is filled by the next skip pass.
// Catalog rows (context_type 'backfill') keep NULL and are never counted. Idempotent: the fill
// script (§11.3) may add the column before the deploy that runs this step.
async function migrateListenedMs(client: Client): Promise<void> {
  const playsInfo = await client.execute("PRAGMA table_info(plays)");
  if (!playsInfo.rows.some((r) => String(r.name) === "listened_ms")) {
    // Two cold instances opening at deploy can both read no column; the one whose ALTER lands
    // second finds the column there, which is the state it wanted (audit 71800 finding 7).
    try {
      await client.execute("ALTER TABLE plays ADD COLUMN listened_ms INTEGER");
    } catch (e) {
      if (!/duplicate column name/i.test(String(e))) throw e;
    }
  }
  await client.execute(
    "CREATE INDEX IF NOT EXISTS idx_plays_listened_null ON plays (played_at) WHERE listened_ms IS NULL AND (context_type IS NULL OR context_type <> 'backfill')",
  );
}

// The catalog segment's rows (segmentRange's `p.context_type = 'backfill'`), newest first, without
// a walk of every play (finding 71488-1). SQLite uses a partial index only for a query whose WHERE
// has a term matching the index's WHERE, so segmentRange's catalog term keeps this exact text.
async function migrateCatalogIndex(client: Client): Promise<void> {
  await client.execute(
    "CREATE INDEX IF NOT EXISTS idx_plays_catalog ON plays (played_at) WHERE context_type = 'backfill'",
  );
}

// Schema 4 (friends, docs/FRIENDS.md §4): whether Spotify says a playlist is public, and whether it is
// collaborative. 1 yes, 0 no, NULL unknown (stored before this step, or Spotify sent no value); a
// friend sees a playlist only when is_public is 1 and is_collab is 0.
async function migratePlaylistPublic(client: Client): Promise<void> {
  const cols = await client.execute("PRAGMA table_info(playlists)");
  for (const col of ["is_public", "is_collab"]) {
    if (cols.rows.some((r) => String(r.name) === col)) continue;
    // Two cold instances can both read no column; the second ALTER finds it there (as step 2).
    try {
      await client.execute(`ALTER TABLE playlists ADD COLUMN ${col} INTEGER`);
    } catch (e) {
      if (!/duplicate column name/i.test(String(e))) throw e;
    }
  }
}

async function migrateTelemetry(client: Client): Promise<void> {
  // Which traffic source made each Spotify call (cron-sync, now-playing, an action…) —
  // added 2026-08-16 so a 429 is attributable to its CALLER, not just its endpoint.
  const apiLogInfo = await client.execute("PRAGMA table_info(api_log)");
  const apiLogCols = new Set(apiLogInfo.rows.map((r) => String(r.name)));
  if (!apiLogCols.has("source")) {
    await client.execute("ALTER TABLE api_log ADD COLUMN source TEXT");
  }
  // The user each row belongs to (multi-user PLAN §4.3): whose Spotify call, whose page
  // timing. Account deletion deletes by it (§12.3). Null for rows with no user (server
  // errors, rows written before Phase 1).
  if (!apiLogCols.has("user_id")) {
    await client.execute("ALTER TABLE api_log ADD COLUMN user_id TEXT");
  }
  // A 429's `reason` from its body (QUOTA_EXCEEDED, or none for a rate limit): how the quota is
  // counted is found from these rows (multi-user PLAN §4.3, §7.9).
  if (!apiLogCols.has("reason")) {
    await client.execute("ALTER TABLE api_log ADD COLUMN reason TEXT");
  }
  const metricsInfo = await client.execute("PRAGMA table_info(client_metrics)");
  if (!metricsInfo.rows.some((r) => String(r.name) === "user_id")) {
    await client.execute("ALTER TABLE client_metrics ADD COLUMN user_id TEXT");
  }
  // The cron tick's steps, harvests and rescans a day, beside its CPU (lane 71734 R0).
  const meterInfo = await client.execute("PRAGMA table_info(cpu_meter)");
  const meterCols = new Set(meterInfo.rows.map((r) => String(r.name)));
  for (const col of ["steps", "harvests", "rescans"]) {
    if (!meterCols.has(col)) await client.execute(`ALTER TABLE cpu_meter ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 0`);
  }
}

// ── One client, no replica ──────────────────────────────────────────────────────────────
// Scanning reads used to be served by a libSQL EMBEDDED REPLICA — a local SQLite copy of the
// store, pulled from the primary and handed out behind a per-request freshness gate. It is
// gone. Production ran with it switched off from 2026-08-03 (each cold serverless instance
// bootstrapped the whole ~17MB copy, which burned 77% of Turso's 3GB/mo syncs quota in three
// days), and on 2026-08-08 the store itself moved to self-hosted sqld, where reads are neither
// metered nor slow enough to be worth a copy. The code, its measurements, and the
// build-time-seed post-mortem (a bundled snapshot goes stale-generation at the primary's first
// replication rotation, which made the normal cold start 2-3× SLOWER) are in git history and
// summarised in docs/GOTCHAS.md.
//
// So a user's database is the whole story for that user's data: every read, every write, all
// of its `meta`. getTelemetryClient() carries only the log tables, and only off the awaited path
// of a user request (fired with `void`, or in after() at /api/metrics), on one 4 s attempt.

// ── The write marker (`meta.write_seq`) ─────────────────────────────────────────────────
// A counter bumped by every write that changes what a CACHED read serves. It is a content
// version, and two mechanisms are built on it:
//   • the LIVE cache keys ("Read caching" below) — the day strip, a day's plays, the all-time
//     list, the playlist grid all take it as an argument purely so it lands in the key, so a
//     write that changed their data produces a different key and the next read recomputes;
//   • the client-side history payload, via the slow marker (`meta.slow_seq_pub`, published at
//     most every 10 min) that getHistoryIndexVersion() serves as the payload's version and its
//     route's ETag.
// It is also how a write made OUTSIDE the app announces itself — scripts/backfill-from-
// backstop.mjs bumps it after replaying captured plays, and that bump is the only thing that
// stops every cached entry and every browser's payload from serving the pre-backfill answer.
// (It formerly gated an embedded replica's freshness; that job is gone with the replica.)
//
// WHICH WRITES BUMP IT — the rule, in one place:
//   BUMP when the write changes a table a cached read serves: plays (including ctx_orphan),
//   tracks, contexts, playlists, playlist_tracks, saved_tracks.
//   DO NOT BUMP for a write that only touches `meta`, `api_log`, `usage_ledger` or
//   `client_metrics`. Nothing cached is derived from them — every meta read goes through
//   getMeta() straight to the store, and the other three are read only by their own
//   diagnostics. That covers tokens, locks, the cooldown, the *_synced_at stamps, the Home
//   payload, and the derived caches (`alltime_stats`, `unique_song_count`). api_log matters
//   most: it is written on essentially every outgoing Spotify call (~6s apart while the app is
//   open), so bumping on it would invalidate every cached read continuously — the exact cost
//   the caching exists to avoid.
// An unnecessary bump is not a correctness bug, it just throws away cache entries and makes
// every browser re-download the history payload. A MISSING bump is a correctness bug: it
// serves rows that the write already replaced.
//
// The bump must be ATOMIC WITH (same batch as) or AFTER the data it announces, never before.
// Announcing late is safe — a reader in the gap simply recomputes one read early. Announcing
// early is not: a read could be cached under a key that claims to include a write the store
// does not have yet.
const WRITE_SEQ_KEY = "write_seq";

/** The bump, as a statement to append to a write batch. Starts the counter at 1 if absent. */
function writeSeqStmt(): InStatement {
  return {
    sql: `INSERT INTO meta (key, value) VALUES ('${WRITE_SEQ_KEY}', '1')
          ON CONFLICT(key) DO UPDATE SET value = CAST(meta.value AS INTEGER) + 1`,
    args: [],
  };
}

/** Bump the marker on its own, for a write that isn't already batched. */
async function bumpWriteSeq(u: UserDb): Promise<void> {
  const client = await u.client();
  await client.execute(writeSeqStmt());
}

// ── The library marker (`meta.library_seq`) ─────────────────────────────────────────────
// A second counter, bumped by the LIBRARY WRITES — playlists (not an artwork-only update), playlist_tracks
// (which tracks, their order), saved_tracks, and a re-page's refresh of a track's fields — and by nothing else.
// It versions the library search payload ("The client-side search payloads" below), the largest
// body this app serves, which must therefore survive a listening session in the browser cache.
// write_seq cannot do that job: it bumps on every play, so the payload would be re-downloaded
// whole after every listen. It rides ALONGSIDE write_seq (never instead of it) — the same write
// still has to move the LIVE cache keys.
//
// Same discipline as write_seq: bump in the same batch as the data, and only when the batch
// actually changed something. A missing bump serves a stale library; an extra one costs a
// re-download.
const LIBRARY_SEQ_KEY = "library_seq";

/** The bump, as a statement to append to a write batch. Starts the counter at 1 if absent. */
function librarySeqStmt(): InStatement {
  return {
    sql: `INSERT INTO meta (key, value) VALUES ('${LIBRARY_SEQ_KEY}', '1')
          ON CONFLICT(key) DO UPDATE SET value = CAST(meta.value AS INTEGER) + 1`,
    args: [],
  };
}

/** The marker as stored (a TEXT column, so compare as strings), or null before the first
 *  bump. Cheap: an indexed single-key lookup — ~20-30ms against Turso (a round trip; the same
 *  cost as `SELECT 1`), and one round trip against the store it runs on now. */
async function readWriteSeq(client: StoreClient): Promise<string | null> {
  const res = await client.execute({
    sql: "SELECT value FROM meta WHERE key = ?",
    args: [WRITE_SEQ_KEY],
  });
  return res.rows[0] ? String(res.rows[0].value) : null;
}

// The store's marker, read ONCE per request and shared: every cached read (see "Read
// caching") keys off it, and three serial single-key reads cost 65-72ms against 23-26ms for
// one (the round-trip note at the top of the file). Same per-request box as
// the token box in auth.ts — React cache() gives a per-request box; outside a
// request (the cron path) cache() has no dispatcher and is a pass-through, so each call reads
// again instead, which is correct, just not deduped. Keyed by (uid, db_name): two users'
// markers are small integers that collide, so a shared box would key one user's cache
// entries off the other's marker (multi-user PLAN §6.2 layer 4).
const seqBox = cache((_uid: Uid, _dbName: string) => ({ p: null as Promise<string | null> | null }));
function primaryWriteSeq(u: UserDb): Promise<string | null> {
  const box = seqBox(u.uid, u.dbName);
  box.p ??= u.client().then(readWriteSeq);
  return box.p;
}

/** Drop this request's shared copy of the marker. Called at the end of every write that bumped
 *  it: the cached reads below key off that copy, so leaving it in place would serve the
 *  PRE-write entry to the read that follows the write — exactly what refreshHistoryAction does
 *  (sync, then re-read the day). Same shape as publishTokens() in auth.ts: a write republishes
 *  what it just made true instead of leaving the request's snapshot stale. */
function dropWriteSeqCache(u: UserDb): void {
  seqBox(u.uid, u.dbName).p = null;
}

// libSQL Row objects aren't plain objects (they carry a prototype + indexed access), so
// React warns when a Server Component passes them straight to a Client Component. Spread
// each into a plain object so query results cross the RSC boundary cleanly.
function plainRows(rows: readonly unknown[]): unknown[] {
  return rows.map((r) => ({ ...(r as object) }));
}

// Cached track rows for a set of ids, chunked to stay under SQLite's bound-variable cap.
async function readCachedTracks(client: StoreClient, ids: string[]): Promise<Map<string, TrackFields>> {
  const cached = new Map<string, TrackFields>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const res = await client.execute({
      sql: `SELECT id, name, artist, uri, album, album_image AS albumImage,
              duration_ms AS durationMs
            FROM tracks WHERE id IN (${chunk.map(() => "?").join(",")})`,
      args: chunk,
    });
    for (const r of plainRows(res.rows) as unknown as TrackFields[]) cached.set(r.id, r);
  }
  return cached;
}

// The unconditional-upsert statement for a track row (used only for rows the diff says
// actually changed — an ON CONFLICT UPDATE writes a row even when the values are identical,
// which Turso billed and which is wasted work on any store).
function trackUpsertStmt(t: TrackFields): InStatement {
  return {
    sql: `INSERT INTO tracks (id, name, artist, uri, album, album_image, duration_ms)
          VALUES (:id, :name, :artist, :uri, :album, :albumImage, :durationMs)
          ON CONFLICT(id) DO UPDATE SET name = excluded.name, artist = excluded.artist,
            album = excluded.album, album_image = excluded.album_image,
            duration_ms = excluded.duration_ms`,
    args: {
      id: t.id,
      name: t.name,
      artist: t.artist,
      uri: t.uri,
      album: t.album,
      albumImage: t.albumImage,
      durationMs: t.durationMs,
    },
  };
}

// The songs whose duration just landed (store-diff.ts durationArrivals) had their plays ruled
// "not skipped" from the unknown duration (skip-rule.ts isSkip), e.g. a song first seen in the
// extended-history import; since lane 71492 also a duration corrected to another value or dropped
// to unknown. Re-open those verdicts in the same batch as the track write, and the
// writer then runs recomputeSkipFlags. Only that song's plays: a verdict reads the play's own
// duration and its predecessor's stamp (finding 8095-1). listened_ms re-opens with it (P2's
// pairing rule: every statement that sets `skipped = NULL` sets `listened_ms = NULL`), and the
// new duration moves the totals, so the statements mark them dirty.
function reopenVerdictStmts(ids: string[]): InStatement[] {
  const out: InStatement[] = [];
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    out.push({
      sql: `UPDATE plays SET skipped = NULL, listened_ms = NULL
            WHERE track_id IN (${chunk.map(() => "?").join(",")})
              AND (skipped IS NOT NULL OR listened_ms IS NOT NULL)
              AND (context_type IS NULL OR context_type <> 'backfill')`,
      args: chunk,
    });
  }
  if (out.length > 0) out.push(ALLTIME_DIRTY_STMT);
  return out;
}

// meta.alltime_dirty = '1' while the stored all-time totals may be wrong (P2, PLAN §8.3). Set by
// the skip pass whenever it fills a pending verdict, by a duration arrival's re-open
// (reopenVerdictStmts) and by the import scripts (scripts/import-tail.mjs importTailStmts, the
// same SQL); cleared only by the recompute from the stored columns.
const ALLTIME_DIRTY_STMT: InStatement = {
  sql: `INSERT INTO meta (key, value) VALUES ('alltime_dirty', '1')
        ON CONFLICT(key) DO UPDATE SET value = '1'`,
  args: [],
};

// ── The all-time accumulator (P2, PLAN §8.3; lane 71479's PLAN_LANES.md "P2") ───────────────
// meta.alltime_stats holds the four AllTimeStats fields plus `throughId`, the largest plays.id
// the totals include. recordPlays ends its write batch with the two statements below: the totals
// advance in SQL over the rowid range `plays.id > throughId` (the plays inserted since, by this
// batch or any writer before it), so two harvests landing overlapping batches, or a re-sent one,
// each add only rows that are new. PLAN names changes() after each insert as the primary form
// once checked inside a Turso batch; the rowid range is its named fallback, which behaves the
// same on a local file and on Turso (PLAN_LANES.md, Departures 1).
// A counted play is real (not backfill) with skipped = 0, adding its listened_ms; a play is new to
// uniqueTracks when no counted play of its track lies at or below throughId (idx_plays_track).
// The advance runs only when every real play in the range is ruled and no real play anywhere has
// listened_ms NULL (a re-opened successor or tie-mate below throughId, lane 71492); a pending one
// (skipped or listened_ms NULL: an out-of-order insert, a failed tail-append guard, an older
// build's row, a re-open) or totals without a throughId (no row, or one an older build wrote) set
// alltime_dirty instead, and the recompute from the stored columns settles them.
// Real-play tests are spelled out here: NOT_BACKFILL is declared further down the module.
const ALLTIME_THROUGH = `(SELECT CASE WHEN json_valid(m.value) THEN
     CASE WHEN json_type(m.value, '$.throughId') = 'integer' THEN json_extract(m.value, '$.throughId') END END
   FROM meta m WHERE m.key = 'alltime_stats')`;
// A real play pending anywhere in the store with listened_ms NULL, through idx_plays_listened_null
// (its WHERE spelled as the index's, so the probe reads only pending rows). This build re-opens a
// row by setting both columns NULL (the pairing rule), so a successor or tie-mate the batch
// re-opened below throughId shows here: a concurrent append may already have moved throughId past
// it, and the totals still hold its old value (Codex review item 2, lane 71492).
const LISTENED_PENDING_ANY = `EXISTS (SELECT 1 FROM plays l
   WHERE l.listened_ms IS NULL AND (l.context_type IS NULL OR l.context_type <> 'backfill'))`;
const ALLTIME_PENDING_IN_RANGE = `(EXISTS (SELECT 1 FROM plays q
   WHERE q.id > ${ALLTIME_THROUGH}
     AND (q.context_type IS NULL OR q.context_type <> 'backfill')
     AND (q.skipped IS NULL OR q.listened_ms IS NULL)) OR ${LISTENED_PENDING_ANY})`;
const ALLTIME_DIRTY_UNLESS_ADVANCE_STMT: InStatement = {
  sql: `INSERT INTO meta (key, value)
        SELECT 'alltime_dirty', '1' WHERE ${ALLTIME_THROUGH} IS NULL OR ${ALLTIME_PENDING_IN_RANGE}
        ON CONFLICT(key) DO UPDATE SET value = '1'`,
  args: [],
};
// Every real play pending, either column, each probe through its partial index (idx_plays_skip_null
// reads the catalog's NULL verdicts too, which the context test then drops). The recompute clears
// meta.alltime_dirty only when this is false in its own batch, so a play a writer landed pending
// after the recompute's skip pass keeps the flag set for the next tick (lane 71492).
const ANY_REAL_PENDING = `(EXISTS (SELECT 1 FROM plays s
   WHERE s.skipped IS NULL AND (s.context_type IS NULL OR s.context_type <> 'backfill')) OR ${LISTENED_PENDING_ANY})`;
const ALLTIME_ADVANCE_STMT: InStatement = {
  sql: `UPDATE meta SET value = (
          SELECT json_object(
            'plays', json_extract(meta.value, '$.plays') + COUNT(c.id),
            'uniqueTracks', json_extract(meta.value, '$.uniqueTracks') + COUNT(DISTINCT CASE WHEN NOT EXISTS (
                SELECT 1 FROM plays o
                WHERE o.track_id = c.track_id AND o.id <= json_extract(meta.value, '$.throughId')
                  AND (o.context_type IS NULL OR o.context_type <> 'backfill') AND o.skipped = 0)
              THEN c.track_id END),
            'durationMs', json_extract(meta.value, '$.durationMs') + COALESCE(SUM(c.listened_ms), 0),
            'since', CASE
              WHEN MIN(c.played_at) IS NULL THEN json_extract(meta.value, '$.since')
              WHEN json_extract(meta.value, '$.since') IS NULL
                OR MIN(c.played_at) < json_extract(meta.value, '$.since') THEN MIN(c.played_at)
              ELSE json_extract(meta.value, '$.since') END,
            'throughId', (SELECT MAX(x.id) FROM plays x))
          FROM plays c
          WHERE c.id > json_extract(meta.value, '$.throughId')
            AND (c.context_type IS NULL OR c.context_type <> 'backfill') AND c.skipped = 0)
        WHERE key = 'alltime_stats'
          AND ${ALLTIME_THROUGH} IS NOT NULL
          AND EXISTS (SELECT 1 FROM plays n WHERE n.id > ${ALLTIME_THROUGH})
          AND NOT ${ALLTIME_PENDING_IN_RANGE}`,
  args: [],
};

// The recompute from the stored columns: one scan of `plays` and no `tracks` probe, since
// listened_ms already holds each play's run (the value the chain walk computes). throughId is
// MAX(id) over every plays row, so the next advance starts after every row this scan saw.
const ALLTIME_RECOMPUTE_SQL = `INSERT INTO meta (key, value)
  SELECT 'alltime_stats', json_object(
    'plays', COUNT(CASE WHEN (context_type IS NULL OR context_type <> 'backfill') AND skipped = 0 THEN 1 END),
    'uniqueTracks', COUNT(DISTINCT CASE WHEN (context_type IS NULL OR context_type <> 'backfill') AND skipped = 0
                                   THEN track_id END),
    'durationMs', COALESCE(SUM(CASE WHEN (context_type IS NULL OR context_type <> 'backfill') AND skipped = 0
                                    THEN listened_ms END), 0),
    'since', MIN(CASE WHEN (context_type IS NULL OR context_type <> 'backfill') AND skipped = 0 THEN played_at END),
    'throughId', COALESCE(MAX(id), 0))
  FROM plays WHERE 1
  ON CONFLICT(key) DO UPDATE SET value = excluded.value`;

// ── History segment versions and counts (P3, PLAN §9.1; lane 71479's PLAN_LANES.md "P3") ──────
// A segment is a UTC month `YYYY-MM` of real plays, or `catalog` for every backfill row whatever
// its date. meta `seg_seq:<segment>` = {"v":<version>,"n":<play rows, skipped ones included>}, and
// meta.seg_seq_through = the largest plays.id the counts include. A write that adds rows moves its
// segments' `n` and `v` through the count step; any other write that changes what a segment's body
// shows (a verdict, listened_ms, an orphan flag, a context's name, a played track's fields) bumps
// that segment's `v` (segBumpStmts and the SQL forms below), so the browser's stored copy of the
// segment is refetched. scripts/import-tail.mjs carries a copy of the count step's SQL.
// SEGMENT_CATALOG and HistoryManifest come from history-segments.ts (the wire types, lane 71484).
/** The segment of the plays row `p` (an alias, or "" for unqualified columns). */
function segOf(p: string): string {
  const c = p ? `${p}.` : "";
  return `CASE WHEN ${c}context_type = 'backfill' THEN '${SEGMENT_CATALOG}' ELSE substr(${c}played_at, 1, 7) END`;
}
const SEG_THROUGH = `(SELECT CAST(t.value AS INTEGER) FROM meta t WHERE t.key = 'seg_seq_through')`;
const SEG_V_PLUS_1 = `json_set(meta.value, '$.v', COALESCE(json_extract(meta.value, '$.v'), 0) + 1)`;

// The count step: each segment's new rows (id > seg_seq_through) add to its `n` and 1 to its `v`,
// then the bookmark moves to MAX(id). It counts rows any writer inserted, at the cost of the new
// rows only (a rowid range). With no bookmark (a store that never ran it) it counts every row once,
// the same answer ensureSegmentSeqs writes.
const SEG_COUNT_STMTS: InStatement[] = [
  {
    sql: `INSERT INTO meta (key, value)
          SELECT 'seg_seq:' || seg, json_object('v', 1, 'n', COUNT(*))
          FROM (SELECT ${segOf("p")} AS seg FROM plays p WHERE p.id > COALESCE(${SEG_THROUGH}, 0))
          WHERE 1 GROUP BY seg
          ON CONFLICT(key) DO UPDATE SET value = json_object(
            'v', COALESCE(json_extract(meta.value, '$.v'), 0) + 1,
            'n', COALESCE(json_extract(meta.value, '$.n'), 0) + json_extract(excluded.value, '$.n'))`,
    args: [],
  },
  {
    sql: `INSERT INTO meta (key, value)
          SELECT 'seg_seq_through', m FROM (SELECT MAX(id) AS m FROM plays WHERE id > COALESCE(${SEG_THROUGH}, 0))
          WHERE m IS NOT NULL
          ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    args: [],
  },
];

/** `v + 1` on each named segment that has a row (no count change). */
function segBumpStmts(segments: string[]): InStatement[] {
  const keys = [...new Set(segments)].map((s) => `seg_seq:${s}`);
  const out: InStatement[] = [];
  for (let i = 0; i < keys.length; i += 500) {
    const chunk = keys.slice(i, i + 500);
    out.push({
      sql: `UPDATE meta SET value = ${SEG_V_PLUS_1} WHERE key IN (${chunk.map(() => "?").join(",")})`,
      args: chunk,
    });
  }
  return out;
}

/** `v + 1` on the segments of the plays rows `p` that `where` selects, decided at commit inside
 *  the caller's batch (for sites whose months only SQL knows: a successor, a track's or a
 *  context's plays through idx_plays_track or idx_plays_context). */
function segBumpWhereStmt(where: string, args: (string | number | null)[] | Record<string, string | number | null>): InStatement {
  return {
    sql: `UPDATE meta SET value = ${SEG_V_PLUS_1}
          WHERE key IN (SELECT 'seg_seq:' || ${segOf("p")} FROM plays p WHERE ${where})`,
    args,
  };
}

/** The segments of the plays of these tracks, bumped: a played track's name, artist, art, album
 *  or duration was written in the same batch (PLAN §9.1). One statement per 500 ids. */
function trackSegBumpStmts(ids: string[]): InStatement[] {
  const out: InStatement[] = [];
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    out.push(segBumpWhereStmt(`p.track_id IN (${chunk.map(() => "?").join(",")})`, chunk));
  }
  return out;
}

/** Every segment recounted in one GROUP BY scan of plays, the bookmark set to MAX(id): a key whose
 *  `n` differs (or is new) gets the count and `v + 1` (`{"v":1,"n":count}` for a new key). With
 *  `onlyIfUnseeded`, both statements do nothing once seg_seq_through exists. */
function segRecountStmts(onlyIfUnseeded: boolean): InStatement[] {
  const gate = onlyIfUnseeded ? `AND ${SEG_THROUGH} IS NULL` : "";
  return [
    {
      sql: `INSERT INTO meta (key, value)
            SELECT 'seg_seq:' || seg, json_object('v', 1, 'n', n)
            FROM (SELECT ${segOf("p")} AS seg, COUNT(*) AS n FROM plays p GROUP BY seg)
            WHERE 1 ${gate}
            ON CONFLICT(key) DO UPDATE SET value = json_object(
              'v', COALESCE(json_extract(meta.value, '$.v'), 0) + 1, 'n', json_extract(excluded.value, '$.n'))
            WHERE json_extract(meta.value, '$.n') IS NOT json_extract(excluded.value, '$.n')`,
      args: [],
    },
    {
      sql: `INSERT INTO meta (key, value)
            SELECT 'seg_seq_through', COALESCE((SELECT MAX(id) FROM plays), 0) WHERE 1 ${gate}
            ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      args: [],
    },
  ];
}

/** Every seg_seq row (a meta range read). */
const SEG_ROWS_SQL = "SELECT key, value FROM meta WHERE key >= 'seg_seq:' AND key < 'seg_seq;'";

/** The heal's count drift (Codex review item 6): each segment whose `n` the recount changed, as
 *  [segment, stored n, recounted n], from the seg_seq rows read before and after the recount in
 *  its batch. Written to meta.seg_drift with one `[segments] drift` line, as the totals' drift
 *  is (alltime_drift); a heal that finds none writes nothing. */
async function recordSegmentDrift(u: UserDb, before: ResultSet, after: ResultSet): Promise<void> {
  const nOf = (rs: ResultSet) =>
    new Map(rs.rows.map((r) => [String(r.key).slice("seg_seq:".length), parseSegSeq(r.value)?.n ?? null]));
  const was = nOf(before);
  const segments: [string, number | null, number | null][] = [];
  for (const [seg, n] of nOf(after)) if (was.get(seg) !== n) segments.push([seg, was.get(seg) ?? null, n]);
  if (segments.length === 0) return;
  const drift = JSON.stringify({ at: new Date().toISOString(), segments });
  console.warn("[segments] drift", drift);
  await setMeta(u, "seg_drift", drift);
}

/** Seed every segment's row and seg_seq_through with one scan when the bookmark is absent (a
 *  database's first read with this code that no recordPlays reached first). */
async function ensureSegmentSeqs(u: UserDb): Promise<void> {
  await (await u.client()).batch(segRecountStmts(true), "write");
}

/** Home's segment manifest (PLAN §9.1, HistoryManifest): each segment's version and play count
 *  and the store's epoch, months newest first, `catalog` last, read with one `meta` statement (a
 *  seg_seq range read plus store_epoch and the bookmark). A database without the bookmark is
 *  seeded first, once. */
async function getHistoryManifest(u: UserDb): Promise<HistoryManifest> {
  const client = await u.client();
  const read = () =>
    client.execute(
      `SELECT key, value FROM meta
       WHERE (key >= 'seg_seq:' AND key < 'seg_seq;') OR key IN ('store_epoch', 'seg_seq_through')`,
    );
  let res = await read();
  if (!res.rows.some((r) => String(r.key) === "seg_seq_through")) {
    await ensureSegmentSeqs(u);
    res = await read();
  }
  let epoch = "";
  const segments: [string, number, number][] = [];
  for (const r of res.rows) {
    const key = String(r.key);
    if (key === "store_epoch") epoch = String(r.value);
    else if (key.startsWith("seg_seq:")) {
      try {
        const o = JSON.parse(String(r.value)) as { v?: unknown; n?: unknown };
        segments.push([key.slice("seg_seq:".length), Number(o.v), Number(o.n)]);
      } catch {
        /* a malformed row is left out; the daily heal rewrites it */
      }
    }
  }
  const rank = (s: string) => (s === SEGMENT_CATALOG ? "" : s);
  segments.sort((a, b) => (rank(a[0]) < rank(b[0]) ? 1 : rank(a[0]) > rank(b[0]) ? -1 : 0));
  return { epoch, segments };
}

// After the re-rule, refresh the cached all-time totals and Home's payload, which embeds them:
// a flipped verdict and the new duration both move the totals, and outside the library sync
// (the playlist page, the tracks route, the actions, the clean task) nothing else refreshes them
// before the next landed play or the daily heal. Unthrottled, since a cache stamped within the
// gate would skip it; durationArrivals lists a song once per duration change (its arrival, and
// since lane 71492 a correction or a drop to unknown), so this runs once per change, never on a
// write that lands no new duration (finding 8133-1). The library sync
// passes `deferRefresh` to the two track writers and runs this once at its end instead of once
// per changed playlist (finding 8150-2).
async function refreshAfterDurationArrivals(u: UserDb): Promise<void> {
  await recomputeAllTimeStats(u);
  await rebuildHomePayload(u);
}

/** The harvest's `last_sync` stamp, which capture health (capture-health.ts) reads. */
function lastSyncStmt(): InStatement {
  return {
    sql: `INSERT INTO meta (key, value) VALUES ('last_sync', :v)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    args: { v: new Date().toISOString() },
  };
}

/** Insert plays, deduped on (track, played_at). Returns how many were new. */
async function recordPlays(u: UserDb, plays: PlayRecord[]): Promise<number> {
  const client = await u.client();
  // An empty list is still a successful read of recently-played, so it is a harvest and
  // stamps last_sync; returning before the stamp read as "History capture stopped" for an
  // account with no recent plays (lane 7650). A failed read never gets here.
  // It reads meta.alltime_dirty with the stamp: a flag a cut-off call or a raced recompute left set
  // is settled here too (the recompute rules every pending play first), not only on a tick that
  // lands a play (Codex review item 2, lane 71492).
  if (plays.length === 0) {
    const [, dirty] = await client.batch(
      [lastSyncStmt(), { sql: "SELECT value FROM meta WHERE key = 'alltime_dirty'", args: [] }],
      "write",
    );
    if (dirty.rows.length > 0) await recomputeAllTimeStats(u);
    return 0;
  }
  // Diff before writing: the sync hands us the same ~50 recently-played rows every couple
  // of minutes, and blindly upserting them burned ~50 billed row writes per tick on
  // identical data. Two small indexed reads find what actually changed; a no-change tick
  // now writes only the last_sync stamp.
  const tracks: TrackFields[] = plays.map((r) => ({
    id: r.trackId,
    name: r.name,
    artist: r.artist,
    uri: r.uri,
    album: r.album,
    albumImage: r.albumImage,
    durationMs: r.durationMs,
  }));
  const cached = await readCachedTracks(client, [...new Set(tracks.map((t) => t.id))]);
  // Every incoming play is at least as recent as the batch's oldest, so one indexed range
  // read covers all the (track, played_at) pairs that could already exist.
  const minAt = plays.reduce((m, p) => (p.playedAt < m ? p.playedAt : m), plays[0].playedAt);
  // In the same read batch: the newest stored real play, the predecessor of a tail append (P2,
  // PLAN §8.3: one indexed read), and the all-time dirty flag, so a tick finds it. The index is
  // named: unnamed, the planner scanned and sorted every plays row on each harvest (audit 71800
  // finding 3); named, it walks idx_plays_played_at back from the newest play and stops at its
  // tie group (catalog rows sit at the 2026-05-30 sentinel, older than any harvested play).
  const [existingRes, newestRes, dirtyRes] = await client.batch(
    [
      {
        sql: `SELECT track_id AS trackId, played_at AS playedAt, skipped, listened_ms AS listenedMs,
                     context_type AS contextType, ctx_orphan AS ctxOrphan
              FROM plays WHERE played_at >= ?`,
        args: [minAt],
      },
      {
        sql: `SELECT p.played_at AS playedAt, p.track_id AS trackId FROM plays p INDEXED BY idx_plays_played_at
              WHERE ${NOT_BACKFILL} ORDER BY p.played_at DESC, p.track_id DESC LIMIT 1`,
        args: [],
      },
      { sql: "SELECT value FROM meta WHERE key = 'alltime_dirty'", args: [] },
    ],
    "read",
  );
  const newest = newestRes.rows[0]
    ? { playedAt: String(newestRes.rows[0].playedAt), trackId: String(newestRes.rows[0].trackId) }
    : null;
  const dirtyAtRead = dirtyRes.rows.length > 0;
  const existingRows = plainRows(existingRes.rows) as unknown as {
    trackId: string;
    playedAt: string;
    skipped: number | null;
    listenedMs: number | null;
    contextType: string | null;
    ctxOrphan: number | null;
  }[];
  const existing = new Set(existingRows.map(playKey));
  // A real play still unruled in the window: a call cut off in the passes after its batch left
  // its new play and that play's reset successor NULL, and its rerun of the same harvest
  // inserts nothing, so the passes run on this instead (finding 8600-1). A completed pass
  // leaves no real play NULL, so a steady tick still runs neither. A NULL listened_ms is pending
  // too (P2): a play an older build or an import wrote, or one from before the column. So is a
  // NULL ctx_orphan: a tail append lands already ruled on skips (P2), so after a cut in the
  // orphan pass its membership verdict is the only NULL left to say the passes never ran.
  const pending = existingRows.some(
    (r) => (r.skipped === null || r.listenedMs === null || r.ctxOrphan === null) && r.contextType !== "backfill",
  );

  const toWrite = tracksNeedingWrite(tracks, cached);
  const stmts: InStatement[] = toWrite.map(trackUpsertStmt);
  // The segments that already hold plays of a written track (P3, PLAN §9.1).
  stmts.push(...trackSegBumpStmts(toWrite.map((t) => t.id)));
  const renamed = identityChanges(tracks, cached);
  const arrived = durationArrivals(tracks, cached);
  stmts.push(...reopenVerdictStmts(arrived));
  // A TAIL APPEND (P2, PLAN §8.3) is a new real play after every stored real play in the chain
  // order (played_at, track_id). Its `skipped` and `listened_ms` are computed here from its
  // predecessor, the newest stored real play read above or the tail append before it in this
  // batch (so they go in in chain order), and written with the insert. The insert writes them
  // only if, at commit, that predecessor is still the newest real play before it and the song's
  // `tracks` row holds the duration they were computed from (a concurrent harvest may have landed
  // a play in between, or a duration); otherwise it writes NULLs and the skip pass rules them.
  // Every other new play goes in with NULLs, as before.
  const durAtCommit = new Map(toWrite.map((t) => [t.id, t.durationMs ?? null]));
  const durationOf = (id: string): number | null =>
    durAtCommit.has(id) ? (durAtCommit.get(id) ?? null) : (cached.get(id)?.durationMs ?? null);
  const afterNewest = (r: PlayRecord) =>
    newest === null ||
    r.playedAt > newest.playedAt ||
    (r.playedAt === newest.playedAt && r.trackId > newest.trackId);
  const others: PlayRecord[] = [];
  const tail: PlayRecord[] = [];
  const tailKeys = new Set<string>();
  for (const r of newPlays(plays, existing)) {
    if (r.contextType === "backfill" || !afterNewest(r)) others.push(r);
    else if (!tailKeys.has(playKey(r))) {
      tailKeys.add(playKey(r));
      tail.push(r);
    }
  }
  tail.sort((a, b) =>
    a.playedAt !== b.playedAt ? (a.playedAt < b.playedAt ? -1 : 1) : a.trackId < b.trackId ? -1 : a.trackId > b.trackId ? 1 : 0,
  );
  type Ruled = { prevKey: string | null; durationMs: number | null; skipped: 0 | 1; listenedMs: number };
  const ruledTail: [PlayRecord, Ruled][] = [];
  let prev = newest;
  for (const r of tail) {
    const durationMs = durationOf(r.trackId);
    const prevAt = prev?.playedAt ?? null;
    ruledTail.push([
      r,
      {
        prevKey: prev ? `${prev.playedAt} ${prev.trackId}` : null,
        durationMs,
        skipped: isSkip(prevAt, r.playedAt, durationMs),
        listenedMs: listenedMs(prevAt, r.playedAt, durationMs),
      },
    ]);
    prev = { playedAt: r.playedAt, trackId: r.trackId };
  }
  const insertResultIdx: number[] = [];
  for (const [r, ruled] of [...others.map((r) => [r, null] as const), ...ruledTail]) {
    insertResultIdx.push(stmts.length);
    // Keep OR IGNORE as a race guard — a concurrent sync may have inserted the same play
    // between our read and this write.
    const cols = {
      trackId: r.trackId,
      playedAt: r.playedAt,
      contextType: r.contextType,
      contextUri: r.contextUri,
    };
    stmts.push(
      ruled === null
        ? {
            sql: `INSERT OR IGNORE INTO plays (track_id, played_at, context_type, context_uri)
                  VALUES (:trackId, :playedAt, :contextType, :contextUri)`,
            args: cols,
          }
        : {
            sql: `INSERT OR IGNORE INTO plays (track_id, played_at, context_type, context_uri, skipped, listened_ms)
                  SELECT :trackId, :playedAt, :contextType, :contextUri,
                         CASE WHEN g.ok THEN :skipped END, CASE WHEN g.ok THEN :listenedMs END
                  FROM (SELECT ((SELECT p.played_at || ' ' || p.track_id FROM plays p
                                 WHERE ${NOT_BACKFILL}
                                   AND (p.played_at < :playedAt OR (p.played_at = :playedAt AND p.track_id < :trackId))
                                 ORDER BY p.played_at DESC, p.track_id DESC LIMIT 1) IS :prevKey
                                AND (SELECT t.duration_ms FROM tracks t WHERE t.id = :trackId) IS :durationMs) AS ok) g`,
            args: { ...cols, ...ruled },
          },
    );
    // An out-of-order insert (a gap-fill landing BETWEEN existing plays) makes the row
    // immediately AFTER it wrong: a verdict is measured from the previous play's end
    // (played_at is an END stamp, C1), and that row's previous play just changed. Re-open
    // the successor of each insert — and ONLY that row. (Under the old start-stamp rule
    // this re-opened the predecessor; a first cut used the whole batch's minAt and re-opened
    // a verdict ~50 rows deep on every landed tick — wave-2 adversarial review, finding A.)
    // It runs inside the batch, right after its INSERT, so it is decided against the store at
    // commit: a harvest that committed a newer play since our read is seen (finding 70114-3),
    // and a call cut off after the batch leaves nothing undone for its rerun, which inserts
    // nothing (70114-2). A tail append has no successor, and the NOT NULL test keeps the
    // just-inserted play's NULLs from counting as a written row.
    // The reset covers TIE-MATES too: a play landing AT a timestamp already in the store can
    // become its tie-mate's predecessor, so the same three rows must not count differently
    // depending on delivery order (wave-3 independent adversarial suite, F2/F3).
    // listened_ms is measured from the same predecessor, so it re-opens with the verdict (P2).
    // A tail append's own row carries its values, so the tie clause leaves that row alone (P2).
    // The successor this re-opens may sit in another segment than the insert (the count step
    // bumps the insert's own): bump it first, while its values still say it is re-opened (P3).
    // A tail append has no successor, and its tie-mates share its month.
    if (!ruled) {
      stmts.push(
        segBumpWhereStmt(
          `(p.skipped IS NOT NULL OR p.listened_ms IS NOT NULL) AND p.id = (
             SELECT s.id FROM plays s
             WHERE s.played_at > :at AND (s.context_type IS NULL OR s.context_type <> 'backfill')
             ORDER BY s.played_at ASC, s.track_id ASC LIMIT 1)`,
          { at: r.playedAt },
        ),
      );
    }
    stmts.push({
      sql: `UPDATE plays SET skipped = NULL, listened_ms = NULL
            WHERE (skipped IS NOT NULL OR listened_ms IS NOT NULL) AND (
                  (played_at = :at AND (context_type IS NULL OR context_type <> 'backfill')${ruled ? " AND track_id <> :self" : ""})
               OR id = (
                SELECT p.id FROM plays p
                WHERE p.played_at > :at AND ${NOT_BACKFILL}
                ORDER BY p.played_at ASC, p.track_id ASC LIMIT 1))`,
      args: ruled ? { at: r.playedAt, self: r.trackId } : { at: r.playedAt },
    });
  }
  // A renamed song can move the verdict of older plays, from any playlist. In the batch, after
  // the `tracks` rows it reads, so a cut-off call never commits the rename without it (70114-2).
  stmts.push(...identityOrphanStmts(renamed));
  // Only announce a change if there IS one. A tick that found nothing new writes just the
  // last_sync stamp below — a meta key, which nothing cached is derived from — and the sync
  // runs every couple of minutes, so bumping unconditionally would throw away every cached
  // read around the clock.
  const changed = stmts.length > 0;
  if (changed) stmts.push(writeSeqStmt());
  // Stamp last_sync atomically with the plays.
  stmts.push(lastSyncStmt());
  // The segment counts (P3, PLAN §9.1: the count step over the rowid range of new plays), then the
  // all-time totals, last in the batch (P2, PLAN §8.3): the advance over the same range, or the
  // dirty flag when it cannot advance.
  if (insertResultIdx.length > 0) {
    stmts.push(...SEG_COUNT_STMTS, ALLTIME_DIRTY_UNLESS_ADVANCE_STMT, ALLTIME_ADVANCE_STMT);
  }
  // Last, read at commit: whether any real play is left with listened_ms NULL (a late insert, its
  // re-opened successor, a tail append whose guard failed, a duration's re-open). A tail append
  // ruled with its insert leaves none, and then the skip pass below is not run (Codex review item 4,
  // lane 71492). LISTENED_PENDING_ANY's probe as a row read, its table named in the text (the meter
  // proxy's fence test reads db.ts's statements with interpolations blanked).
  const pendingAt = changed ? stmts.length : -1;
  if (changed) {
    stmts.push({
      sql: `SELECT 1 AS pending FROM plays l
            WHERE l.listened_ms IS NULL AND (l.context_type IS NULL OR l.context_type <> 'backfill') LIMIT 1`,
      args: [],
    });
  }
  const results = await client.batch(stmts, "write");
  const pendingAfter = pendingAt >= 0 && results[pendingAt].rows.length > 0;
  // A no-change tick (the steady-state cron every couple of minutes) wrote only last_sync —
  // nothing a cached read serves — so skip the orphan recompute (~0.2s UPDATE over zero rows)
  // it would otherwise pay each tick.
  const inserted = insertResultIdx.length > 0;
  // Give the plays we just inserted (or a cut-off call left, `pending`) their membership
  // verdict before anything reads them.
  if (inserted || pending) await recomputeOrphanFlags(u, { newOnly: true });
  // …and rule on skips: every pending play — the new ones and the successors the batch
  // re-opened — has its predecessor in the store now. With no new play, a song's duration
  // that landed also re-opened its plays' verdicts in the batch. Only when the batch's last read
  // found one pending, or the window held one (a verdict an older build left NULL).
  if (pendingAfter || pending) await recomputeSkipFlags(u);
  if (!inserted && arrived.length > 0) await refreshAfterDurationArrivals(u);
  // The write moved the marker; drop this request's copy so the read that follows re-keys.
  if (changed) dropWriteSeqCache(u);
  let added = 0;
  for (const i of insertResultIdx) added += Number(results[i].rowsAffected);
  // The batch advanced the all-time totals by the plays it inserted (P2). When they may be wrong
  // (meta.alltime_dirty: found at the read, set by the batch because the new range held a pending
  // play, or by the skip pass that just filled one), recompute them from the stored columns now,
  // which clears the flag. A steady tick that finds no flag reads nothing more.
  if (dirtyAtRead || inserted || pending) await maybeRecomputeAllTimeStats(u);
  return added;
}

/** The all-time recompute, only when meta.alltime_dirty says the stored totals may be wrong
 *  (P2, PLAN §8.3). It replaced a 10-minute gate (ALLTIME_GATE_MS) on a recompute that ran
 *  after every landed play: the totals now advance in recordPlays' batch, so a recompute is
 *  needed only after the events that set the flag. */
async function maybeRecomputeAllTimeStats(u: UserDb): Promise<void> {
  if ((await getMeta(u, "alltime_dirty")) === null) return;
  await recomputeAllTimeStats(u);
}

/** Cache resolved context (playlist/album/artist) names so "From" shows a name. */
async function recordContexts(u: UserDb, contexts: ContextRecord[]): Promise<void> {
  if (contexts.length === 0) return;
  const client = await u.client();
  const now = new Date().toISOString();
  await client.batch(
    [
      // A name that resolves or changes moves the segments of the plays from that context
      // (idx_plays_context), decided before the upsert overwrites the stored name (P3, PLAN §9.1).
      ...contexts.map((c) =>
        segBumpWhereStmt(
          `p.context_uri = :uri AND (SELECT x.name FROM contexts x WHERE x.uri = :uri) IS NOT :name`,
          { uri: c.uri, name: c.name },
        ),
      ),
      ...contexts.map((c) => ({
        sql: `INSERT INTO contexts (uri, name, type, checked_at)
              VALUES (:uri, :name, :type, :at)
              ON CONFLICT(uri) DO UPDATE SET name = excluded.name, checked_at = excluded.checked_at`,
        args: { uri: c.uri, name: c.name, type: c.type, at: now },
      })),
      writeSeqStmt(),
    ],
    "write",
  );
  // The write moved the marker; drop this request's copy so the read that follows re-keys.
  dropWriteSeqCache(u);
}

// Negative-cached (name IS NULL) contexts get re-checked this often. Keeps the cache
// self-healing — if the app ever leaves dev mode (403s lift) or a 404 was transient,
// names appear within a month with no manual cleanup, at ~a few extra calls/month.
const NEGATIVE_RECHECK_MS = 30 * 24 * 60 * 60 * 1000;

/** The candidates from `cands` that have no `contexts` row yet. This is the per-sync
 *  resolution check: a never-seen context can only enter the store via a play in the
 *  incoming batch, so checking the batch's own URIs (≤50, indexed) answers the same
 *  question the full unresolvedContextUris() scan answered — that scan billed ~14K
 *  primary rows per sync call (plays scan + contexts probe per row) and ran ~1,000+
 *  times a day across the cron tick and the open-tab refresh. The negative-cache
 *  re-check that the full query also covers is not lost: the sync runs the full pass
 *  once a day (see syncRecentPlays). */
async function unseenContexts(u: UserDb, 
  cands: { uri: string; type: string }[],
): Promise<{ uri: string; type: string }[]> {
  if (cands.length === 0) return [];
  const client = await u.client();
  const uris = [...new Set(cands.map((c) => c.uri))];
  const res = await client.execute({
    sql: `SELECT uri FROM contexts WHERE uri IN (${uris.map(() => "?").join(",")})`,
    args: uris,
  });
  const seen = new Set(res.rows.map((r) => String(r.uri)));
  const out: { uri: string; type: string }[] = [];
  for (const c of cands) {
    if (!seen.has(c.uri)) {
      seen.add(c.uri); // dedupe within the batch too
      out.push(c);
    }
  }
  return out;
}

/** Context URIs worth resolving: never-seen ones first, then negative-cached ones whose
 *  re-check window has lapsed. Callers cap the batch, so the ordering keeps stale
 *  re-checks from starving genuinely new contexts.
 *
 *  A full plays scan (~14K rows) — the once-a-day pass only.
 *  Per-sync resolution goes through unseenContexts() above. */
async function unresolvedContextUris(u: UserDb): Promise<{ uri: string; type: string }[]> {
  const client = await u.client();
  const cutoff = new Date(Date.now() - NEGATIVE_RECHECK_MS).toISOString();
  const res = await client.execute({
    sql: `SELECT DISTINCT p.context_uri AS uri, p.context_type AS type,
            (c.uri IS NULL) AS isNew
          FROM plays p LEFT JOIN contexts c ON c.uri = p.context_uri
          WHERE p.context_uri IS NOT NULL
            AND (c.uri IS NULL
                 OR (c.name IS NULL AND (c.checked_at IS NULL OR c.checked_at < :cutoff)))
          ORDER BY isNew DESC`,
    args: { cutoff },
  });
  // Ledgered here, not at the call site: this is the once-a-day pass, and the sync route
  // cannot see whether the gate opened on this tick. The pass also counts the plays rows,
  // skipped and backfill included, for every linear cost's size (modeledPlaysCount): one
  // COUNT a day, off the awaited path, charged with the pass (finding 70146-1).
  afterResponse(() => countPlaysRows(u));
  return (plainRows(res.rows) as unknown as { uri: string; type: string }[]).map(
    ({ uri, type }) => ({ uri, type }),
  );
}

// The "From" (source) of a play. Normally the context's resolved name, falling back to its
// type. BUT: Spotify keeps reporting a playlist as the context even after the playlist ends
// and it auto-plays recommended "next" songs that were never in the playlist — so those
// reads are misleading. When a play's context is a playlist WE HAVE CACHED and the played
// song isn't a member, the source blanks to NULL (the UI renders "—"). Two guards keep that
// honest: (1) only blank when the playlist's tracks are cached, so an unsynced or foreign
// playlist we can't verify still shows its name instead of being wrongly blanked; (2) match
// membership by (artist, title) identity, not track id — Spotify hands the same song
// different ids in a playlist vs. recently-played, so an id match would drop real plays.
//
// That verdict is STORED, in `plays.ctx_orphan`, not recomputed per row. As a live expression
// it was two correlated `playlist_tracks` subqueries per OUTPUT row — the dominant cost of the
// all-time list when it was measured against a local SQLite copy (medians, n=5: 63ms →
// 8.9ms; history search 36ms → 5.7ms). Against Turso the same change was marginal (903ms →
// 705ms) and for one day's plays nothing (41ms either way) — that backend's variance swamped
// it.
// It is also a poor fit for live evaluation: the answer depends on playlist membership, which
// changes only when a playlist is synced, while the expression re-derived it on every render.
// recomputeOrphanFlags() refreshes it exactly when membership can have changed.
//
// `p` = the play row, `c` = its joined contexts row. NULL ctx_orphan (a play recorded before
// the column existed, or before its playlist was cached) reads as non-orphan — the same
// answer the guarded expression gave for an unverifiable playlist.
function sourceExpr(p: string, c: string): string {
  return `CASE WHEN ${p}.ctx_orphan = 1 THEN NULL
               ELSE COALESCE(${c}.name, ${p}.context_type) END`;
}

// The membership verdict, as SQL over the play row `p`. This is the ONLY place the rule
// lives; sourceExpr reads what this writes (scripts/verify-derived.mjs keeps a literal copy).
//
// The member search starts from the SONG (multi-user PLAN §8.2): the play's own `tracks` row
// `me`, the rows sharing its identity `tm` through idx_tracks_artist_name, then their
// memberships `plm` through idx_pltracks_track, filtered to the playlist. `CROSS JOIN` pins
// that loop order: left to itself SQLite walks the playlist's members and probes `tracks` for
// each, which costs ~2 × the playlist's size per play judged (379.9 rows a play on the Oct 14
// backup) against ~2.6 for this order. Same verdict as that member walk on every play
// (STORE_MIGRATION §3; tests/orphan-scope.test.ts pins it case by case).
export const ORPHAN_PREDICATE = `
  CASE WHEN p.context_type = 'playlist' AND p.context_uri IS NOT NULL
            AND EXISTS (SELECT 1 FROM playlist_tracks pl
                        WHERE pl.playlist_id = replace(p.context_uri, 'spotify:playlist:', ''))
            AND NOT EXISTS (
              SELECT 1 FROM tracks me CROSS JOIN tracks tm CROSS JOIN playlist_tracks plm
              WHERE me.id = p.track_id
                AND lower(tm.artist) = lower(me.artist) AND lower(tm.name) = lower(me.name)
                AND plm.track_id = tm.id
                AND plm.playlist_id = replace(p.context_uri, 'spotify:playlist:', ''))
       THEN 1 ELSE 0 END`;

/** Ids per scoped orphan statement: bounds the bound-argument count of one UPDATE. */
const ORPHAN_SCOPE_CHUNK = 100;

/** A play whose stored verdict is missing or differs from the rule's. */
const ORPHAN_STALE = `(p.ctx_orphan IS NULL OR p.ctx_orphan <> (${ORPHAN_PREDICATE}))`;

// Each flipped row comes back (RETURNING) so a caller can count flips: the file client reports
// rowsAffected 0 for a statement that returns rows.
function orphanUpdateStmt(where: string, args: string[]): InStatement {
  return {
    sql: `UPDATE plays AS p SET ctx_orphan = (${ORPHAN_PREDICATE}) WHERE ${where} RETURNING ${segOf("")} AS seg`,
    args,
  };
}

/** One orphan flip as two statements for one batch: the segment bump of the rows it is about to
 *  flip (P3, PLAN §9.1), then the flip. The bump evaluates the verdict before the flip writes it,
 *  so it picks exactly the rows whose value changes, and it commits with the flip (Codex review
 *  item 7, lane 71485: the bump was a second round trip after the flip's RETURNING, so a call cut
 *  off between the two left the month's version unmoved). Cost: the verdict is evaluated twice
 *  over the flip's scope (one playlist's plays, one renamed song's plays, the unruled rows). */
function orphanFlipStmts(where: string, args: string[]): InStatement[] {
  return [segBumpWhereStmt(`(${where}) AND p.ctx_orphan IS NOT (${ORPHAN_PREDICATE})`, args), orphanUpdateStmt(where, args)];
}

/** The `{ playlistIds }` re-judgment as statements, one per chunk of ids. storePlaylistTracks
 *  runs them inside its batch, so the snapshot it stores never commits without them (finding
 *  7994-4: a throw between the two left the snapshot stored, and the snapshot-gated rerun
 *  skipped the playlist and never re-judged its plays). */
function playlistOrphanStmts(playlistIds: string[]): InStatement[] {
  const stmts: InStatement[] = [];
  for (let i = 0; i < playlistIds.length; i += ORPHAN_SCOPE_CHUNK) {
    const ids = playlistIds.slice(i, i + ORPHAN_SCOPE_CHUNK);
    stmts.push(
      ...orphanFlipStmts(
        `${ORPHAN_STALE} AND p.context_uri IN (${ids.map(() => "?").join(", ")})`,
        ids.map((id) => `spotify:playlist:${id}`),
      ),
    );
  }
  return stmts;
}

/** The `{ identities }` re-judgment as statements, one per chunk of identities; empty for an
 *  empty list. recordPlays, storePlaylistTracks and storeSavedTracks run them inside their batch,
 *  after the `tracks` rows they read, so a rename never commits without them (findings 70114-2
 *  and 70116-2: a throw after the batch left the rename stored, and the rerun saw no rename and
 *  never re-judged the song's older plays). */
function identityOrphanStmts(identities: { name: string; artist: string }[]): InStatement[] {
  const stmts: InStatement[] = [];
  for (let i = 0; i < identities.length; i += ORPHAN_SCOPE_CHUNK) {
    const ids = identities.slice(i, i + ORPHAN_SCOPE_CHUNK);
    stmts.push(
      ...orphanFlipStmts(
        `${ORPHAN_STALE} AND p.track_id IN (SELECT x.id FROM tracks x WHERE ${ids
          .map(() => "(lower(x.artist) = lower(?) AND lower(x.name) = lower(?))")
          .join(" OR ")})`,
        ids.flatMap((t) => [t.artist, t.name]),
      ),
    );
  }
  return stmts;
}

/** Refresh the stored `ctx_orphan` verdict, and return how many rows changed.
 *
 *  A verdict reads two things: the play's playlist's memberships, and the identity (name,
 *  artist) of the play's song and of those members. So it goes stale only when one of them is
 *  written, and each scope covers one kind of write:
 *    `{ newOnly }`     plays we just recorded have no verdict yet; nobody else's changed.
 *    `{ playlistIds }` those playlists' memberships changed (tracks stored or removed, a
 *                      playlist deleted, the library rewrite's purge), so only plays FROM them
 *                      can flip. Served by idx_plays_context.
 *    identities        `tracks` rows were renamed (store-diff.ts identityChanges: each one's
 *                      old and new name/artist), so only plays whose song has one of those
 *                      identities can flip, from whichever playlist. Served by
 *                      idx_tracks_artist_name and idx_plays_track. Not an option here any more:
 *                      every writer that renames runs identityOrphanStmts inside its own batch
 *                      (findings 70114-2, 70116-2).
 *    `{}`              full pass: the one-time backfill and a manual repair. No write path
 *                      calls it (L10, STORE_MIGRATION §12, "1910b").
 *  An EMPTY id or identity list means nothing changed and runs nothing; it never widens to
 *  the full pass.
 *
 *  Only rows whose verdict actually flips are written, so a steady-state sync that re-stores
 *  an unchanged playlist writes zero rows — a no-op UPDATE is still a written row (which Turso
 *  billed). Measured on the live DB: 0 rows and ~0.2-0.4s for the scoped modes. */
async function recomputeOrphanFlags(
  u: UserDb,
  opts: {
    playlistIds?: string[];
    newOnly?: boolean;
  } = {},
): Promise<number> {
  if (opts.playlistIds?.length === 0) return 0;
  const client = await u.client();
  // One statement per chunk of the scope; the unscoped and newOnly forms are one statement.
  // newOnly deliberately does NOT evaluate the predicate in the WHERE clause: the point is to
  // avoid running it over every historical play just to learn nothing changed.
  const scoped: InStatement[] = [];
  if (opts.newOnly) {
    scoped.push(...orphanFlipStmts("p.ctx_orphan IS NULL", []));
  } else if (opts.playlistIds) {
    scoped.push(...playlistOrphanStmts(opts.playlistIds));
  } else {
    // Only the UNSCOPED pass is ledgered here; the rewrite's purge pass is ledgered by its
    // caller, and the rest are bounded by construction (a ≤50-row partial index, one
    // playlist's plays, one renamed song's plays) and would be noise.
    ledgerAddLinear(u, "orphan_full_pass", orphanFullPassRows);
    scoped.push(...orphanFlipStmts(ORPHAN_STALE, []));
  }
  // Each bump and its flip in one batch (orphanFlipStmts), one pair per round trip as before.
  let changed = 0;
  for (let i = 0; i < scoped.length; i += 2) {
    const [, res] = await client.batch(scoped.slice(i, i + 2), "write");
    changed += res.rows.length;
  }
  // `plays` is served by cached reads and this ran AFTER its caller's batch already bumped,
  // so the flags need their own announcement or an entry cached in between holds rows whose
  // verdict is stale. Only when rows actually flipped: the common case is 0, and a bump there
  // would discard every cached read on every sync tick for nothing. The extra round trip is
  // paid only on a real change, and this is a background write path either way.
  if (changed > 0) await bumpWriteSeq(u);
  return changed;
}

// Backfilled plays (context_type = 'backfill') are catalog imports, not listening: songs
// from the pre-tracking era logged once (played_at = the 2026-05-30 sentinel, the day
// before tracking began) so they stay known and searchable after their playlists are
// deleted (Rem, 2026-08-15; scripts/backfill-scan.mjs writes them). They are EXCLUDED
// from every listening counter — all-time totals, the day strip, day rows — and INCLUDED
// wherever a song's history/existence is the point (the search payloads, per-play
// history, source labels, the all-time list).
const NOT_BACKFILL = `(p.context_type IS NULL OR p.context_type <> 'backfill')`;

// A play with less than 40% of the song actually listened is a SKIP (src/lib/skip-rule.ts
// owns the rule and the fraction). Listened time is estimated exactly as the hours are: the
// run from the PREVIOUS play's end to this play's end, capped at song length — Spotify's
// played_at is the END of a play (C1, burn lazyboy-review 2026-10-03). The verdict is
// materialized in plays.skipped by recomputeSkipFlags() (NULL = not yet ruled, shown until
// it is), and every list and counter filters on it.
const NOT_SKIPPED = `(p.skipped IS NULL OR p.skipped = 0)`;

/** The skip pass's UPDATEs a write batch: with that batch's segment bumps (one statement per 500
 *  months), the dirty flag and the write marker, under the 500 statements a batch the store's
 *  other writers keep (audit 71800 finding 1). */
const SKIP_PASS_CHUNK = 480;

/** Rule on every pending (skipped or listened_ms NULL) real play from its PREDECESSOR: ran =
 *  min(gap from the previous play, duration); skipped = ran < 40% of duration. No
 *  predecessor, unknown duration or a clock-weird negative gap counts as not-skipped (be
 *  permissive); when the duration lands later, the track write re-opens that song's plays
 *  (reopenVerdictStmts) and they are ruled again here. A play is ruled the moment it
 *  lands — its predecessor is already stored.
 *  Runs after each sync that inserted plays, and after one whose window still holds a pending
 *  real play (a cut-off call's rerun, finding 8600-1); the pending set is tiny (idx_plays_skip_null).
 *
 *  TIES (two plays sharing one played_at) break on track_id, everywhere a gap chain is
 *  ordered — a verdict is a fact about the TIMELINE, and the rowid tie-break made it an
 *  arrival artifact: which of the pair got skipped depended on delivery order (wave-3
 *  independent adversarial suite, F1-F3).
 *
 *  It rules plays.listened_ms (P2) in the same walk, from the same predecessor (skip-rule.ts
 *  listenedMs). A play is pending when either column is NULL, and the pass writes only the
 *  columns it read as NULL: a stored verdict stays as it is when only listened_ms was missing (a
 *  row from before the column, or one an older build wrote). A batch that fills anything sets
 *  meta.alltime_dirty. */
async function recomputeSkipFlags(u: UserDb): Promise<void> {
  const client = await u.client();
  // The window starts at the last real play BEFORE the oldest pending one, so that pending
  // play has its predecessor in hand (all its tie-mates come along; they're skipped below).
  // One MIN per pending column, each through its partial index (idx_plays_skip_null,
  // idx_plays_listened_null).
  const res = await client.execute(`
    WITH firstPending AS (
      SELECT MIN(at) AS at FROM (
        SELECT MIN(p2.played_at) AS at FROM plays p2
        WHERE p2.skipped IS NULL
          AND (p2.context_type IS NULL OR p2.context_type <> 'backfill')
        UNION ALL
        SELECT MIN(p4.played_at) AS at FROM plays p4
        WHERE p4.listened_ms IS NULL
          AND (p4.context_type IS NULL OR p4.context_type <> 'backfill')))
    SELECT p.id AS id, p.played_at AS playedAt, p.skipped AS skipped,
           p.listened_ms AS listenedMs, t.duration_ms AS durationMs
    FROM plays p LEFT JOIN tracks t ON t.id = p.track_id
    WHERE ${NOT_BACKFILL}
      AND p.played_at >= COALESCE(
            (SELECT MAX(p3.played_at) FROM plays p3
             WHERE p3.played_at < (SELECT at FROM firstPending)
               AND (p3.context_type IS NULL OR p3.context_type <> 'backfill')),
            (SELECT at FROM firstPending),
            '9999')
    ORDER BY p.played_at ASC, p.track_id ASC`);
  const rows = plainRows(res.rows) as unknown as {
    id: number;
    playedAt: string;
    skipped: number | null;
    listenedMs: number | null;
    durationMs: number | null;
  }[];
  const updates: InStatement[] = [];
  const months: string[] = []; // the month of each update's row, in step with `updates`
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.skipped !== null && r.listenedMs !== null) continue;
    const prevAt = i > 0 ? rows[i - 1].playedAt : null;
    const sets: string[] = [];
    const args: (number | string | null)[] = [];
    if (r.skipped === null) {
      sets.push("skipped = ?");
      args.push(isSkip(prevAt, r.playedAt, r.durationMs));
    }
    // A NULL verdict beside a stored listened_ms is an older build's re-open (it sets `skipped`
    // NULL alone): the predecessor or the duration moved, so listened_ms is measured again with
    // the verdict (lane 71490, finding 71489-1).
    if (r.listenedMs === null || r.skipped === null) {
      sets.push("listened_ms = ?");
      args.push(listenedMs(prevAt, r.playedAt, r.durationMs));
    }
    // Written only if, at commit, the row still holds the values read (the NULLs, and a stored
    // listened_ms being measured again), its song still has the duration read, and its
    // predecessor in the chain still ends where the one read did. A writer that landed a play
    // before it or a new duration after this read has re-ruled it (or will), and this stale
    // answer must not overwrite that (Codex review item 1, lane 71492). The `q.played_at <=` bound
    // repeats what the OR implies so the predecessor is a range search of idx_plays_played_at; the
    // OR alone walked the index from the newest play to this row (audit 71800 finding 2).
    months.push(r.playedAt.slice(0, 7));
    updates.push({
      sql: `UPDATE plays SET ${sets.join(", ")}
            WHERE id = ? AND ${sets.map((s) => `${s.split(" ")[0]} IS ?`).join(" AND ")}
              AND (SELECT t.duration_ms FROM tracks t WHERE t.id = plays.track_id) IS ?
              AND (SELECT q.played_at FROM plays q
                   WHERE (q.context_type IS NULL OR q.context_type <> 'backfill')
                     AND q.played_at <= plays.played_at AND (q.played_at < plays.played_at OR q.track_id < plays.track_id)
                   ORDER BY q.played_at DESC, q.track_id DESC LIMIT 1) IS ?`,
      args: [
        ...args,
        r.id,
        ...sets.map((s) => (s.startsWith("skipped") ? r.skipped : r.listenedMs)),
        r.durationMs,
        prevAt,
      ],
    });
  }
  if (updates.length > 0) {
    // At most SKIP_PASS_CHUNK UPDATEs a batch, each batch with the months of its rows (every one a
    // real play; P3, PLAN §9.1) and the dirty flag: after schema step 2 without the fill every real
    // play is pending, and one batch held them all (audit 71800 finding 1: ~23,000 statements in one
    // request for Rem's store). A cut between batches leaves the rest pending for the next pass.
    // Each batch also moves the write marker: this runs AFTER the caller's batch already bumped, and
    // skipped is filtered by cached reads (day lists, counters, the history payload) — without its
    // own announcement, an entry cached between the insert-bump and this write serves pre-verdict
    // rows for its whole TTL (audit 2026-08-19, T1.4). In the batch, not a round trip after it, so a
    // cut between the two cannot leave a committed batch unannounced (audit 71800 finding 6).
    for (let i = 0; i < updates.length; i += SKIP_PASS_CHUNK) {
      await client.batch(
        [
          ...updates.slice(i, i + SKIP_PASS_CHUNK),
          ...segBumpStmts(months.slice(i, i + SKIP_PASS_CHUNK)),
          ALLTIME_DIRTY_STMT,
          writeSeqStmt(),
        ],
        "write",
      );
      dropWriteSeqCache(u);
    }
  }
}

// `source` is the context (playlist/album name, or type) of the MOST RECENT play
// only — not every context the track ever appeared in, which would be misleading
// (a one-off queue shouldn't read as "in this playlist"). IFNULL keeps a play with no
// context_type or a pending skip verdict from sorting first: SQLite sorts NULL before 0.
const SELECT_TRACK = `
  SELECT t.id, t.name, t.artist, t.uri, t.album, t.album_image AS albumImage,
    t.duration_ms AS durationMs,
    COUNT(p.id) AS plays, MAX(p.played_at) AS lastPlayed, MIN(p.played_at) AS firstPlayed,
    (SELECT ${sourceExpr("p2", "c2")}
       FROM plays p2 LEFT JOIN contexts c2 ON c2.uri = p2.context_uri
       WHERE p2.track_id = t.id
       ORDER BY (IFNULL(p2.context_type, '') = 'backfill') ASC, (IFNULL(p2.skipped, 0) = 1) ASC,
                p2.played_at DESC LIMIT 1) AS source
  FROM plays p LEFT JOIN tracks t ON t.id = p.track_id`;

// Estimated time *actually* listened per play (skip-rule.ts listenedMs): the run from the
// previous play's end, capped at the song's length. A skipped/partial play counts only the
// seconds it ran; a fully-played one counts ~its length; a play after an idle stretch is
// capped at the song length (not the idle gap). Under 5 s counts zero (so flicking through
// tracks never inflates listened time). 10-min fallback when a track's duration is unknown.
//
// Computed in JS, not SQL, as a style choice: the equivalent `LAG() OVER (ORDER BY
// played_at)` is NOT pathological — against a local SQLite copy it was ~1.5× a plain ordered
// fetch (15.0 vs 10.4ms median, n=9, 2026-08-01), and an earlier "~3s" figure here was a
// single-shot timing that did not reproduce. Since P2 each play's value is stored in
// plays.listened_ms (recomputeSkipFlags and recordPlays' tail appends), and the all-time
// recompute sums that column instead of walking the chain (lane 71482 removed orderedRealPlays,
// its full plays scan with a `tracks` probe a row).

// One row per individual play (no GROUP BY): each listen keeps its own timestamp and the
// context it was played from. `lastPlayed` carries that single play's time; `plays` is 1.
const selectPlay = (extra = "") => `
  SELECT t.id, t.name, t.artist, t.uri, t.album, t.album_image AS albumImage,
    t.duration_ms AS durationMs, 1 AS plays,
    p.played_at AS lastPlayed, p.played_at AS firstPlayed,
    ${sourceExpr("p", "c")} AS source${extra}
  FROM plays p LEFT JOIN tracks t ON t.id = p.track_id
    LEFT JOIN contexts c ON c.uri = p.context_uri`;
const SELECT_PLAY = selectPlay();

/** Search history by track name or artist; "" returns most recently played. Returns each
 *  play as its own row (not collapsed into a per-song count), newest first, so you see the
 *  actual time of every listen. The "" rows are the refresh delta Home patches its history
 *  with (lane 71486, Codex review item 12): real plays only, each with its listened_ms, so a
 *  patched play is [t, m, s, 0, listenedS] like a merged month play, and a catalog row stamped
 *  inside the window is not taken for a new play. */
async function searchHistory(u: UserDb, query: string, limit = 300): Promise<TrackStats[]> {
  const client = await u.client();
  const q = query.trim();
  if (!q) {
    const res = await client.execute({
      sql: `${selectPlay(", p.listened_ms AS listenedMs")} WHERE ${NOT_SKIPPED} AND ${NOT_BACKFILL}
            ORDER BY p.played_at DESC LIMIT ?`,
      args: [limit],
    });
    return plainRows(res.rows) as unknown as TrackStats[];
  }
  const like = `%${q}%`;
  const res = await client.execute({
    sql: `${SELECT_PLAY} WHERE (t.name LIKE ? OR t.artist LIKE ?) AND ${NOT_SKIPPED}
          ORDER BY p.played_at DESC LIMIT ?`,
    args: [like, like, limit],
  });
  // Only the LIKE branch is ledgered: the empty-query branch above is the bounded indexed
  // head/delta read the history refresh uses, and charging it this cost would be a lie.
  // Sized off the plays rows, which the plan walks (finding 70146-5), not the tracks table.
  const matched = res.rows.length;
  ledgerAddLinear(u, "search_fallback", (plays) => searchHistoryLikeRows(plays, matched));
  return plainRows(res.rows) as unknown as TrackStats[];
}

// ── Read caching (Next's data cache, keyed on the write marker) ─────────────────────────────
// The render-path reads below answer the same question over and over — the day strip, one
// day's plays, the playlist grid — against a store that only ever grows at "now". Each one is a
// scan against a remote store, so a second visit to the same day re-ran the whole thing to
// produce a byte-identical answer (and on Turso, which billed rows SCANNED, re-paid for every
// row). Medians (min-max), n=7, 2026-08-05, 6,995 plays, straight at Turso's primary
// (`bench-reads.mjs day` re-runs the first two):
//   one day's plays, unbounded scan   722ms (170-1,023)      ~6,995 rows scanned
//   the same day, range-bounded       498ms (88-693)         ~90 rows scanned
//   the 14-day strip                  896ms (235-3,008)
//   the whole-history strip           1,405ms (1,047-4,474)  ← fired on EVERY Home mount
//   the playlist grid                 28ms (24-55)
//   one indexed meta key              21ms (20-115)
// Half an hour later the same box measured 136ms (113-418) / 58ms (42-174) for the first two —
// the absolute numbers are session weather, per the warning at the top of this file. What
// reproduced across both replicates is the SHAPE: the unbounded read costs ~2× the bounded one
// and scans ~75× the rows, and both are far above the ~20ms a cache hit replaces.
//
// So each goes through unstable_cache, in one of two shapes:
//   • FROZEN — a day at or older than today-2 in the USER'S zone. Its plays almost never
//     change (plays arrive at "now"; the sync reaches back only Spotify's last-50 window) —
//     but "almost" is the point: the backstop replay inserts into arbitrary past days, and
//     source/ctx_orphan/skipped rewrites touch old rows too. So frozen entries carry the
//     write marker in their key like everything else (audit 2026-08-19, T1.7); what makes
//     them "frozen" now is only the longer TTL on superseded keys.
//   • LIVE — today, yesterday, the strip, the playlist grid. Keyed on
//     `meta.write_seq`, so ANY write that changes what they read produces a different cache key
//     and the next read recomputes. That is what keeps TODAY honest on the existing ~2-min
//     cadence: recordPlays bumps the marker exactly when new plays land, and dropWriteSeqCache()
//     drops this request's copy of it, so the re-read that follows a sync cannot be served a
//     pre-sync entry. The TTL on these entries is a garbage bound on superseded keys, NOT the
//     freshness mechanism — the key is.
// A frozen entry still expires daily rather than taking `revalidate: false`, even though its
// plays are immutable: two of its columns are derived and can still be rewritten later — `source` resolves from `contexts`
// (a name that 403'd at play time can resolve a month on) and from `plays.ctx_orphan`, which
// flips when a playlist's membership changes. A day's expiry bounds that at one re-read, and
// with the range bound below that re-read scans ~90 rows, not ~7,000.
// If the marker can't be read, the call runs UNCACHED: without it there is no proof an entry
// is current, and fresh-but-slow beats stale.
//
// THE CACHE OUTLIVES THE DEPLOYMENT — so the key must identify the SHAPE, not just the data.
// Vercel's Data Cache is not cleared by a deploy. Every key above answers "is this entry's DATA
// current"; none of them answers "was this entry written by code that returned the same TYPE".
// A deploy that changes what a cached function RETURNS therefore reads its predecessor's
// entries and hands the new code an old-shaped value — which is exactly how the search index
// shipped broken on 2026-08-05 (details on SEARCH_INDEX_SHAPE below; the payload arrived with
// no tracks in it and every client silently lost its index).
// The rule, for all of these: CHANGING THE RETURN SHAPE OF A CACHED READ MEANS MOVING ITS CACHE
// KEY in the same commit — bump a shape token in the key parts (what the search payloads do) or
// rename the key array. `TrackStats`, `DayStats` and `StoredPlaylist` are the shapes the five
// entries below serve; add or remove a field on any of them and their keys must move with it.
// A stale-shaped entry cannot be detected at runtime and does not expire for a day
// (`FROZEN_TTL_S`: "plays-by-day-frozen", like the two search payloads and "history-segment") or an hour
// (`LIVE_TTL_S`: "all-time-plays", "daily-stats", "plays-by-day-live", "stored-playlists").
const FROZEN_TTL_S = 86_400; // a frozen day re-reads at most once a day (see above)
const LIVE_TTL_S = 3_600; // garbage bound only; write_seq in the key is what keeps these fresh
// A day is frozen once it is today-2 or older in the user's zone.
const FROZEN_AFTER_DAYS = 2;

/** The cache-key component for a LIVE read: the primary's write marker, or null when it can't
 *  be read (→ the caller must skip the cache rather than guess). */
async function liveKey(u: UserDb): Promise<string | null> {
  try {
    return (await primaryWriteSeq(u)) ?? "0";
  } catch {
    return null;
  }
}

function isFrozenDay(day: string, zone: DayZone): boolean {
  return day <= addDays(todayIn(zone), -FROZEN_AFTER_DAYS);
}

/** Most-played tracks all-time, capped so the list never balloons to thousands.
 *  Feeds the history table when the "All time" card is selected. `plays` is all-time. */
const allTimePlaysCached = userCache(
  "all-time-plays",
  (uid: Uid, dbName: string, limit: number, _seq: string) => readAllTimePlays(userDb(uid, dbName), limit),
  [],
  { revalidate: LIVE_TTL_S },
);
async function getAllTimePlays(u: UserDb, limit: number): Promise<TrackStats[]> {
  // Slow marker, not the live one: this read costs ~25K billed rows per rebuild (full
  // scan + a per-track source subquery), and per-play freshness on the all-time ranking
  // is not worth ~2M/hour of listening (see the slow-marker note).
  const seq = await slowSeq(u);
  return seq === null
    ? readAllTimePlays(u, limit)
    : allTimePlaysCached(u.uid, await u.epoch(), u.dbName, limit, seq);
}

async function readAllTimePlays(u: UserDb, limit: number): Promise<TrackStats[]> {
  const client = await u.client();
  const res = await client.execute({
    sql: `${SELECT_TRACK} WHERE ${NOT_SKIPPED} GROUP BY t.id
          ORDER BY plays DESC, lastPlayed DESC, t.name ASC LIMIT ?`,
    args: [limit],
  });
  // Inside the read, not in getAllTimePlays: a cache hit costs nothing and must not be
  // charged as a rebuild. Same rule for every instrumented read below.
  ledgerAddLinear(u, "alltime_list", allTimeListRebuildRows);
  return plainRows(res.rows) as unknown as TrackStats[];
}

/** All-time totals across every recorded play (for the history "All time" card). */
async function getAllTimeStats(u: UserDb): Promise<{
  plays: number;
  uniqueTracks: number;
  durationMs: number;
  since: string | null; // earliest recorded play (ISO), null if none
}> {
  // Read the cached value: recomputing it is a scan over EVERY play, which is multi-second
  // against a remote store and shouldn't run on render. recordPlays advances it in its write
  // batch (P2). Cold (never cached) → compute once and cache. The stored row also carries
  // `throughId`, the accumulator's bookmark, which no reader is handed.
  const v = await getMeta(u, "alltime_stats");
  if (v) {
    try {
      return pickAllTimeStats(JSON.parse(v));
    } catch {
      /* fall through and recompute */
    }
  }
  return recomputeAllTimeStats(u);
}

/** The four AllTimeStats fields of a stored or recomputed `alltime_stats` value. */
function pickAllTimeStats(o: Record<string, unknown>): AllTimeStats {
  return {
    plays: Number(o.plays),
    uniqueTracks: Number(o.uniqueTracks),
    durationMs: Number(o.durationMs),
    since: o.since == null ? null : String(o.since),
  };
}
const ALLTIME_FIELDS = ["plays", "uniqueTracks", "durationMs", "since"] as const;

/** A build without P2 (a rollback, or the running build between P2's fill and its deploy, PLAN
 *  §11.3) re-opens and re-rules `skipped` alone, so a row it re-ruled keeps the listened_ms measured
 *  from its old predecessor or old duration, and no pending probe finds it (lane 71489's finding
 *  71489-1, Codex review item 3). That build's all-time recompute writes alltime_stats without
 *  `throughId`, which this build always writes, so stored totals without one mean an older build
 *  wrote them last: then one chain walk re-opens (both columns NULL, the pairing rule) every ruled
 *  real play whose listened_ms differs from the chain's, and the skip pass that follows rules them
 *  again and moves their months. One read of every real play with its song's duration, charged as
 *  the recompute's scan; nothing when throughId is there or no totals are stored (a cold store). */
async function reopenAfterOlderBuild(u: UserDb): Promise<void> {
  const v = await getMeta(u, "alltime_stats");
  if (v === null) return;
  try {
    if (Number.isInteger((JSON.parse(v) as Record<string, unknown>).throughId)) return;
  } catch {
    /* unreadable totals: walk the chain */
  }
  ledgerAddLinear(u, "alltime_recompute", allTimeRecomputeRows);
  const client = await u.client();
  const res = await client.execute(`
    SELECT p.id AS id, p.played_at AS playedAt, p.skipped AS skipped,
           p.listened_ms AS listenedMs, t.duration_ms AS durationMs
    FROM plays p LEFT JOIN tracks t ON t.id = p.track_id
    WHERE ${NOT_BACKFILL}
    ORDER BY p.played_at ASC, p.track_id ASC`);
  const rows = plainRows(res.rows) as unknown as {
    id: number;
    playedAt: string;
    skipped: number | null;
    listenedMs: number | null;
    durationMs: number | null;
  }[];
  const stale: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.skipped === null || r.listenedMs === null) continue; // pending: the skip pass rules it
    const prevAt = i > 0 ? rows[i - 1].playedAt : null;
    if (r.listenedMs !== listenedMs(prevAt, r.playedAt, r.durationMs)) stale.push(r.id);
  }
  if (stale.length === 0) return;
  const stmts: InStatement[] = [];
  for (let i = 0; i < stale.length; i += 500) {
    const chunk = stale.slice(i, i + 500);
    stmts.push({
      sql: `UPDATE plays SET skipped = NULL, listened_ms = NULL WHERE id IN (${chunk.map(() => "?").join(",")})`,
      args: chunk,
    });
  }
  stmts.push(ALLTIME_DIRTY_STMT);
  await client.batch(stmts, "write");
}

/** Recompute and cache the all-time totals from the stored columns (P2, PLAN §8.3): rule any
 *  pending play first, then one statement scans `plays` (ALLTIME_RECOMPUTE_SQL) and writes the
 *  totals with `throughId`, in the batch that clears meta.alltime_dirty. Runs when a tick finds
 *  the flag (maybeRecomputeAllTimeStats), on a cold read, after a duration arrival, and as the
 *  daily heal. `heal` (the daily route only) compares the totals stored before with the
 *  recomputed ones, inside the same batch, and when a field differs while the flag was clear,
 *  records meta.alltime_drift and logs one `[alltime] drift` line. */
async function recomputeAllTimeStats(u: UserDb, opts: { heal?: boolean } = {}): Promise<AllTimeStats> {
  await reopenAfterOlderBuild(u);
  await recomputeSkipFlags(u);
  // One scan of every plays row, charged as the scan starts (the store size it is sized from is
  // read before this batch rewrites alltime_stats, as the chain scan's charge was).
  ledgerAddLinear(u, "alltime_recompute", allTimeRecomputeRows);
  const client = await u.client();
  const all = await client.batch(
    [
      "SELECT key, value FROM meta WHERE key IN ('alltime_stats', 'alltime_dirty')",
      ALLTIME_RECOMPUTE_SQL,
      // Cleared only with no real play pending at this commit (ANY_REAL_PENDING).
      `DELETE FROM meta WHERE key = 'alltime_dirty' AND NOT ${ANY_REAL_PENDING}`,
      // An older build's all-time gate reads this stamp, which this build no longer writes. With
      // none stored, a rolled-back build recomputes on its first landed play, and its totals (no
      // throughId) make the roll-forward walk the chain in reopenAfterOlderBuild (lane 71491,
      // Codex review item 3).
      "DELETE FROM meta WHERE key = 'alltime_at'",
      "SELECT value FROM meta WHERE key = 'alltime_stats'",
      // The heal also recounts every history segment's `n` and moves the `v` of any it finds
      // wrong (P3, PLAN §9.1); in the same batch, a second GROUP BY scan of plays. The seg_seq
      // rows read before and after it (meta only) are what the drift record compares.
      ...(opts.heal ? [SEG_ROWS_SQL, ...segRecountStmts(false), SEG_ROWS_SQL] : []),
    ],
    "write",
  );
  const [before, , , , after] = all;
  if (opts.heal) await recordSegmentDrift(u, all[all.length - 4], all[all.length - 1]);
  const recomputed = JSON.parse(String(after.rows[0].value)) as Record<string, unknown>;
  const stats = pickAllTimeStats(recomputed);
  if (opts.heal) {
    const prior = (k: string) => before.rows.find((r) => String(r.key) === k)?.value;
    const storedRaw = prior("alltime_stats");
    if (storedRaw != null && prior("alltime_dirty") == null) {
      let stored: Record<string, unknown> | null = null;
      try {
        stored = JSON.parse(String(storedRaw)) as Record<string, unknown>;
      } catch {
        stored = null;
      }
      if (!stored || ALLTIME_FIELDS.some((k) => (stored[k] ?? null) !== (recomputed[k] ?? null))) {
        const drift = JSON.stringify({ at: new Date().toISOString(), stored: stored ?? String(storedRaw), recomputed });
        console.warn("[alltime] drift", drift);
        await setMeta(u, "alltime_drift", drift);
      }
    }
  }
  return stats;
}

/** Daily self-check that Spotify still stamps played_at at the END of a play (skip-rule.ts
 *  playedAtConvention). If it flipped, every skip verdict is inverted, so log loudly and keep
 *  the last result in `meta.played_at_convention` for a capture-health surface to read
 *  (the hourly health check's `convention` reason reads it, getHealthMarks). */
async function checkPlayedAtConvention(u: UserDb): Promise<ReturnType<typeof playedAtConvention>> {
  const client = await u.client();
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const res = await client.execute({
    sql: `SELECT p.played_at AS playedAt, t.duration_ms AS durationMs
          FROM plays p LEFT JOIN tracks t ON t.id = p.track_id
          WHERE p.played_at >= :since AND ${NOT_BACKFILL}
          ORDER BY p.played_at ASC, p.track_id ASC`,
    args: { since },
  });
  const result = playedAtConvention(
    plainRows(res.rows) as unknown as { playedAt: string; durationMs: number | null }[],
  );
  if (result.inverted) {
    console.error(
      "[skip-rule] played_at no longer looks like an END stamp — skip verdicts are inverted",
      result,
    );
  }
  await setMeta(u, "played_at_convention", JSON.stringify({ ...result, at: new Date().toISOString() }));
  return result;
}

/** Per-day plays / unique songs / listening time, most recent first. */
// Every play is filed under the local day it STARTED on, in the user's own zone (lib/play-day.ts; Rem, Dec 23,
// 2026, call 2 A). `zone` is the user's IANA zone (the `tzname` cookie, else meta user_tz), or, when no browser has
// published one, the fixed offset in minutes east of UTC the `tzoffset` cookie carries, clamped to real zones. These
// reads used to shift every play by one offset, the one in force now, through SQLite's date(), so a play within an
// hour of a past clock change landed a day off ("acceptable for personal history", the note said), and a play that
// ran past midnight landed on the day it ended.
// A play's start as an epoch second, in SQL: its end minute minus its startBackSec, at most MAX_RUN_S, lib/play-day.ts
// playStartOf, the same numbers the history segments carry, so the browser files it on the same day. '%f' is the end's
// SS.SSS inside its minute; + 999 and the integer division round up.
const PLAY_START_SQL = `((CAST(strftime('%s', p.played_at) AS INTEGER) / 60) * 60 - MIN(MAX((COALESCE(p.listened_ms, 0) - CAST(ROUND(strftime('%f', p.played_at) * 1000) AS INTEGER) + 999) / 1000, 0), ${MAX_RUN_S}))`;
// How far past a day's end a play that started on it can end, for the index range on played_at: MAX_RUN_S, the most a
// start is read back from its end, so the range holds every play filed on the day (review of lane 72720, item 6: one
// bound everywhere; a song over six hours used to be filed by its start in the day strip and missed by the day read).
const PLAY_RUN_MARGIN_MS = MAX_RUN_S * 1000;
// The day reads' cache keys name the rule they file by: a numeric zone's key was the same as the old build's, which
// filed each play by its end, so its entries were served on (review of lane 72720, item 6). start2: lane 72745.
const DAY_RULE = "start2";
const isoAt = (sec: number) => new Date(sec * 1000).toISOString();

const dailyStatsCached = userCache(
  "daily-stats",
  (uid: Uid, dbName: string, zone: DayZone, days: number, _seq: string) =>
    readDailyStats(userDb(uid, dbName), zone, days),
  [DAY_RULE],
  { revalidate: LIVE_TTL_S },
);
async function getDailyStats(u: UserDb, zone: DayZone = 0, days = 14): Promise<DayStats[]> {
  const seq = await liveKey(u);
  return seq === null
    ? readDailyStats(u, zone, days)
    : dailyStatsCached(u.uid, await u.epoch(), u.dbName, zone, days, seq);
}

async function readDailyStats(u: UserDb, zone: DayZone = 0, days = 14): Promise<DayStats[]> {
  // Only fetch the recent window we actually display (a couple extra days of buffer for the
  // tz day-edge), so this stays cheap as total history grows — not a full-table scan. The window
  // starts at the local midnight of the day `days + 2` days back, so its oldest day is counted
  // whole, as readPlaysByDay counts it (finding 70115-1): an instant cut that day part way and the
  // strip's oldest card short.
  const edgeDay = addDays(todayIn(zone), -(days + 2));
  return readDailyFrom(u, zone, isoAt(dayStartSec(edgeDay, zone)), days);
}

/** The day cards of every play filed on or after the local day that starts at `windowFrom` (an ISO instant, a day's
 *  start in `zone`), newest `days` first: readDailyStats's read, and the payload rebuild's window (windowedDaily). */
async function readDailyFrom(u: UserDb, zone: DayZone, windowFrom: string, days: number): Promise<DayStats[]> {
  const client = await u.client();
  // Uses idx_plays_played_at. Listened ms = the run from the previous play, capped at song length,
  // computed in JS (see the note above SELECT_PLAY for why the window function isn't used). The fetch
  // reaches back to the last play before the cutoff, so the window's first play has its
  // predecessor; that play itself is not counted.
  type WindowRow = {
    playedAt: string;
    trackId: string;
    durationMs: number | null;
    skipped: number | null;
    listenedMs: number | null;
  };
  const readWindow = async (from: string): Promise<WindowRow[]> => {
    const res = await client.execute({
      // LEFT and INNER measured indistinguishable here, rows identical (primary 66/104ms LEFT
      // vs 68/47ms INNER, medians n=15×2, 2026-08-01) — the old "INNER was 150ms-1.5s+" figure
      // did not reproduce. LEFT is kept as the default style, not for performance.
      sql: `SELECT p.played_at AS playedAt, p.track_id AS trackId, t.duration_ms AS durationMs,
                   p.skipped AS skipped, p.listened_ms AS listenedMs
            FROM plays p LEFT JOIN tracks t ON t.id = p.track_id
            WHERE ${NOT_BACKFILL}
              AND p.played_at >= COALESCE(
                    (SELECT MAX(p3.played_at) FROM plays p3
                     WHERE p3.played_at < :cutoff
                       AND (p3.context_type IS NULL OR p3.context_type <> 'backfill')),
                    :cutoff)
            ORDER BY p.played_at ASC, p.track_id ASC`,
      args: { cutoff: from },
    });
    const got = plainRows(res.rows) as unknown as WindowRow[];
    // The window's real row count, so this one is modeled off what was actually scanned.
    afterResponse(() => ledgerAdd("day_strip", dailyStatsRows(got.length)));
    return got;
  };
  let cutoff = windowFrom;
  let rows = await readWindow(cutoff);
  // Nothing in the window but its predecessor: a user with no play since the window began. The predecessor is their
  // newest real play, so the window is measured back from it instead, to the same local midnight readDailyStats
  // uses, and the strip is their last listening days rather than empty (finding 71783-F1, lane 71788). The second
  // read runs for such a user only.
  // A played_at Date.parse cannot read (the rest of this module compares them as strings) keeps the first read.
  const newest = rows.length ? Date.parse(rows[rows.length - 1].playedAt) : NaN;
  if (Number.isFinite(newest) && rows.every((r) => r.playedAt < cutoff)) {
    const edgeDay = addDays(dayOf(Math.floor(newest / 1000), zone), -(days + 2));
    cutoff = isoAt(dayStartSec(edgeDay, zone));
    rows = await readWindow(cutoff);
  }
  // The window's first local day: a play that ended inside the window but started before it is filed on an earlier
  // day, which this read does not hold whole, so it is left out like the predecessor.
  const firstDay = dayOf(Math.floor(Date.parse(cutoff) / 1000), zone);
  const byDay = new Map<string, { plays: number; tracks: Set<string>; ms: number }>();
  for (let i = 0; i < rows.length; i++) {
    // The predecessor fetched from before the window, and skips, stay in the gap chain (as
    // the previous play of the row after them) but never count as plays or time.
    if (rows[i].playedAt < cutoff || rows[i].skipped === 1) continue;
    const day = dayOf(playStartOf(rows[i].playedAt, rows[i].listenedMs), zone);
    if (day < firstDay) continue;
    const ms = listenedMs(i > 0 ? rows[i - 1].playedAt : null, rows[i].playedAt, rows[i].durationMs);
    let acc = byDay.get(day);
    if (!acc) {
      acc = { plays: 0, tracks: new Set(), ms: 0 };
      byDay.set(day, acc);
    }
    acc.plays++;
    acc.tracks.add(rows[i].trackId);
    acc.ms += ms;
  }
  return [...byDay.entries()]
    .map(([day, a]) => ({ day, plays: a.plays, uniqueTracks: a.tracks.size, durationMs: a.ms }))
    .sort((x, y) => (x.day < y.day ? 1 : -1))
    .slice(0, days);
}

/** Whether any play exists strictly before the start of the given local day — lets the day
 *  strip decide if it can expand to show older days. Cheap existence check (idx_plays_played_at). */
async function hasPlaysBeforeDay(u: UserDb, day: string, zone: DayZone = 0): Promise<boolean> {
  const client = await u.client();
  // Start of `day` in the user's local zone, as an epoch second: a play filed before it started before it.
  const startSec = dayStartSec(day, zone);
  const res = await client.execute({
    sql: `SELECT EXISTS(SELECT 1 FROM plays p WHERE p.played_at < :ceiling AND ${PLAY_START_SQL} < :startSec
            AND ${NOT_BACKFILL} AND ${NOT_SKIPPED}) AS e`,
    args: { ceiling: new Date(startSec * 1000 + PLAY_RUN_MARGIN_MS).toISOString(), startSec },
  });
  return !!(res.rows[0] && Number(res.rows[0].e));
}

/** Tracks played on a specific local day (YYYY-MM-DD), most-played first.
 *  `plays`/`lastPlayed` are scoped to that day; `source` is where the song's most recent
 *  play overall came from (TrackStats), which can be a later day's.
 *
 *  Two cache shapes, one per day-kind — see "Read caching" above for which and why. */
// Both day-kinds carry the write marker in the key now. The frozen shape used to key on
// (day, offset) alone — "its plays can no longer change" — but two writers rejected that
// premise in practice: the backstop replay (scripts/backfill-from-backstop.mjs) inserts
// plays into arbitrary past days and its write_seq bump couldn't reach a markerless key,
// and `source`/`ctx_orphan`/`skipped` rewrites always could change a frozen day's rows
// (audit 2026-08-19, T1.7). The store is self-hosted — a re-read after a bump costs ~90
// unmetered rows — so the longer TTL is the only remaining difference: a superseded
// frozen key lingers a day, a live one an hour.
const playsByDayFrozen = userCache(
  "plays-by-day-frozen",
  (uid: Uid, dbName: string, day: string, zone: DayZone, _seq: string) =>
    readPlaysByDay(userDb(uid, dbName), day, zone),
  [DAY_RULE],
  { revalidate: FROZEN_TTL_S },
);
const playsByDayLive = userCache(
  "plays-by-day-live",
  (uid: Uid, dbName: string, day: string, zone: DayZone, _seq: string) =>
    readPlaysByDay(userDb(uid, dbName), day, zone),
  [DAY_RULE],
  { revalidate: LIVE_TTL_S },
);
async function getPlaysByDay(u: UserDb, day: string, zone: DayZone = 0): Promise<TrackStats[]> {
  const seq = await liveKey(u);
  if (seq === null) return readPlaysByDay(u, day, zone);
  const epoch = await u.epoch();
  if (isFrozenDay(day, zone)) return playsByDayFrozen(u.uid, epoch, u.dbName, day, zone, seq);
  return playsByDayLive(u.uid, epoch, u.dbName, day, zone, seq);
}

async function readPlaysByDay(u: UserDb, day: string, zone: DayZone = 0): Promise<TrackStats[]> {
  const client = await u.client();
  // The start-second range is the AUTHORITY on which local day a play belongs to (call 2 A: the
  // day it started; it was a date() equality on the end, shifted by one offset, before).
  // What it can't do is drive an index (a function of the column), so on its own this read
  // SCANNED THE WHOLE plays TABLE for the ~90 rows of one day: `SCAN p USING COVERING INDEX
  // sqlite_autoindex_plays_1`. The redundant range bound is the same window expressed in raw
  // UTC instants, which idx_plays_played_at can seek: `SEARCH p USING INDEX
  // idx_plays_played_at (played_at>? AND played_at<?)`. Interleaved medians against the primary,
  // n=7 each, 2026-08-05: 722ms → 498ms in one session and 136ms → 58ms in another — and
  // ~6,995 rows scanned → ~90, which is what the read quota actually counts.
  // Verified equal, not assumed: old vs new returned identical rows for all 67 days in the
  // store, and a deliberately 1h-off range made 29 of them disagree — the check can fail.
  // Both halves re-run with `node --env-file=.env.local scripts/bench-reads.mjs day`.
  // Since call 2 A the range runs PLAY_RUN_MARGIN_MS past the day's end, for a play that started
  // on the day and ended after it: the night's first hours, a few more rows read.
  const startSec = dayStartSec(day, zone);
  const endSec = dayStartSec(addDays(day, 1), zone);
  const res = await client.execute({
    sql: `${SELECT_TRACK}
          WHERE p.played_at >= :from AND p.played_at < :to
            AND ${NOT_BACKFILL} AND ${NOT_SKIPPED}
            AND ${PLAY_START_SQL} >= :startSec AND ${PLAY_START_SQL} < :endSec
          GROUP BY t.id ORDER BY plays DESC, lastPlayed DESC`,
    args: {
      startSec,
      endSec,
      from: isoAt(startSec),
      to: new Date(endSec * 1000 + PLAY_RUN_MARGIN_MS).toISOString(),
    },
  });
  // A frozen day served from the cache never reaches here and is correctly charged nothing.
  // The returned rows are grouped per song, so the day's typical play count models the scan
  // better than res.rows.length would. Each returned song's `source` subquery reads all of that
  // song's plays, modeled at the store's plays per track (finding 70146-4).
  const songs = res.rows.length;
  afterResponse(() =>
    modeledPlaysPerTrack(u).then((perTrack) => ledgerAdd("day_plays", dayPlaysRows(undefined, songs * perTrack))),
  );
  return plainRows(res.rows) as unknown as TrackStats[];
}

// ── The Home payload (`meta.home_payload`) ──────────────────────────────────────────────
// Everything /home renders, materialized as ONE row at WRITE time, so a page load costs one
// indexed meta read instead of a query plan.
//
// What it replaces: the page ran two reads in parallel (the 14-day strip + the all-time
// totals) and then a third that could not start until the first answered, because which day
// Home opens on is `daily[0].day`. Two or three sequential waves, on every load. The primary
// is a self-hosted sqld reached over a Tailscale Funnel, where a round trip is ~70ms+ before
// any query runs, so the waves cost more than the work in them — and they recomputed an answer
// that cannot change between syncs. Plays only arrive through syncRecentPlays (the ~2-min
// pinger on /api/cron/sync, the open tab's POST /api/sync), so the write is the only moment
// the answer moves: build it there, read it here.
//
// The rebuild calls readDailyStats/readPlaysByDay directly rather than their unstable_cache
// wrappers: those exist to keep a RENDER fresh against write_seq, and the write path has no use
// for a cache entry it is in the middle of making redundant. What it writes is persisted and
// served to every later page load until something writes again, so it must read the store
// itself, never a cache.
//
// It does NOT bump write_seq. Per the write-marker rule above, a write that only touches
// `meta` must not bump: nothing cached is derived from `meta`, so there is nothing to announce
// this to, and an extra bump would discard every cached read for a write none of them serve.
//
// The row OUTLIVES A DEPLOY — the same hazard the Data Cache has — so it carries a shape
// token. A deploy that changes what the payload holds would otherwise hand new code the old
// deploy's object; instead the mismatch reads as absent, Home falls back to the live queries
// for that one load, and the next rebuild writes the new shape. Move HOME_PAYLOAD_SHAPE in the
// same commit as any change to HomePayload.
//
// Staleness bound: the rebuild is triggered by the sync, so the two columns that are DERIVED
// rather than recorded — `source` (a context name that 403'd can resolve later) and
// `ctx_orphan` (flips when a playlist's membership changes) — can sit stale in the payload
// until the next sync that lands a play rebuilds it. Same tradeoff the frozen-day cache
// entries take, and it self-heals on the next play. Since lane 70129 (finding 70114-4) a sync
// that resolves a context name rebuilds too, so for `source` the bound holds only for a name
// the now-playing route records; `ctx_orphan` keeps it.
// v3 (lane 72720, call 2 A): `dayZone`, and every day bucket filed by the play's start in that zone.
// v4 (lane 72745): the start is exact to the second, so a play started just after midnight moves to its own day.
export const HOME_PAYLOAD_SHAPE = "v4";
const HOME_PAYLOAD_KEY = "home_payload";
// The strip width Home renders on first paint; it extends on demand from dailyStatsAction.
const HOME_DAILY_DAYS = 14;
// The local days a rebuild re-reads when it can keep the stored payload's older cards (lane
// 71738 row 2): today and the three days before it. A day leaves the window three days after
// it ends; until then a late play, a skip verdict or a listened time can still move its card.
const HOME_WINDOW_DAYS = 4;
// The zone a user who has not published one yet is assumed to be in. The payload is built on
// the WRITE path, where there is no browser and therefore no `tzoffset` cookie —
// tzOffsetMinutes() returns 0 (UTC) in a cron context, which would bucket days wrong for every
// read of the payload. Each user's browser publishes its IANA zone (`user_tz`); until one has,
// New York, Rem's. The OFFSET is computed per rebuild below from the zone, never pinned to
// whichever of −240/−300 was true when this shipped.
const HOME_TZ = "America/New_York";

export type HomePayload = {
  shape: string;
  builtAt: string; // ISO, for debugging a payload that looks wrong
  tzOffsetMinutes: number; // the zone's offset at the build, for the times the page renders without a cookie
  dayZone: DayZone; // the zone the day buckets below were filed in (payloadDayZone)
  // The newest stored play (MAX(plays.id), AUTOINCREMENT so never reused) when the build began,
  // read before the day reads; homePayloadCurrent() compares it with the store's (finding
  // 7994-2), and the next rebuild keeps this payload's older cards only when no play stored
  // since falls before its window (lane 71738 row 2). Null on an empty store.
  maxPlayId: number | null;
  daily: DayStats[];
  allTime: AllTimeStats;
  initialDay: string;
  initialTracks: TrackStats[];
};

/** Minutes to ADD to UTC for `zone` at `at` — the same convention as tz.ts's
 *  tzOffsetMinutes(), read off the zone itself so it follows DST (−240 in EDT, −300 in EST).
 *  lib/play-day.ts zoneOffsetAt does the reading. */
function zoneOffsetMinutes(zone: string, at: Date = new Date()): number {
  return zoneOffsetAt(zone, Math.floor(at.getTime() / 1000));
}

/** The zone the payload files plays in: the user's published zone (`user_tz`); with none, the
 *  offset payloadTzOffset picks from the browser's last-published one; with neither, New York.
 *  A request files them in tz.ts tzDayZone's: the `tzname` cookie first, the same zone in the
 *  steady state. */
function payloadDayZone(zone: string | null, storedOffset: number | null): DayZone {
  if (zone) return zone;
  if (storedOffset !== null) return payloadTzOffset(storedOffset, zoneOffsetMinutes(HOME_TZ));
  return HOME_TZ;
}

/** The offset the payload buckets with: the browser's last-published one, unless it differs
 *  from the home zone's current offset by exactly 60 min. That is a DST change no browser has
 *  reported yet (the stored −240 outlives Nov 1 until a tab posts −300), so the zone wins;
 *  any other difference means the user really is elsewhere (burn lazyboy-review, L1). */
export function payloadTzOffset(stored: number | null, zoneOffset: number): number {
  if (stored === null || Math.abs(stored - zoneOffset) === 60) return zoneOffset;
  return stored;
}

// Whether a play stored since the prior build falls before the window: the rowid range past
// the build, a handful of rows. The `+` keeps SQLite off idx_plays_played_at, which it picked
// without it and walked every play before the window (7,001 rows read on a 7,376-play store,
// sqld's count; tests/lane71754-home-payload-window.test.ts checks the plan).
const LATE_PLAY_SQL = "SELECT EXISTS(SELECT 1 FROM plays WHERE id > :built AND +played_at < :start) AS e";

/** The strip a full read would give, from the stored payload's cards older than the window and
 *  a read of the window alone (lane 71738 row 2), or null when only a full read can say: no
 *  prior payload with `maxPlayId`, another offset, a play stored since it that falls before the
 *  window (a late insert, a sync cut off before its rebuild, an import), or fewer than 14 days
 *  newer than the full read's oldest day, which its instant cutoff can leave partial. */
async function windowedDaily(
  u: UserDb,
  prior: HomePayload | null,
  zone: DayZone,
  maxPlayId: number | null,
): Promise<DayStats[] | null> {
  if (!prior || prior.dayZone !== zone || typeof prior.maxPlayId !== "number" || maxPlayId === null) {
    return null;
  }
  const today = todayIn(zone);
  const startDay = addDays(today, -(HOME_WINDOW_DAYS - 1));
  const startSec = dayStartSec(startDay, zone);
  const windowStart = isoAt(startSec);
  const client = await u.client();
  // A play filed before the window can end inside it, up to PLAY_RUN_MARGIN_MS in: a late one that
  // ends that early also sends this build to the full read.
  const late = await client.execute({
    sql: LATE_PLAY_SQL,
    args: { built: prior.maxPlayId, start: new Date(startSec * 1000 + PLAY_RUN_MARGIN_MS).toISOString() },
  });
  if (Number(late.rows[0]?.e)) return null;
  const edgeDay = addDays(today, -(HOME_DAILY_DAYS + 2));
  const fresh = await readDailyFrom(u, zone, windowStart, HOME_DAILY_DAYS);
  const kept = prior.daily.filter((d) => d.day < startDay && d.day > edgeDay);
  const merged = [...fresh, ...kept].sort((x, y) => (x.day < y.day ? 1 : -1));
  return merged.length >= HOME_DAILY_DAYS ? merged.slice(0, HOME_DAILY_DAYS) : null;
}

/** Recompute Home's whole first paint and store it. Called from the sync (see
 *  `syncRecentPlays`) whenever plays land, a context name resolves, or the stored payload is
 *  older than the newest stored play or bucketed with another offset, and by Home itself when
 *  the row is missing. Keeps the stored cards older than the window when windowedDaily can;
 *  `full` (the daily chores) reads the whole strip, so a rewrite no play announces (a track's
 *  length, a script's skip rule) reaches the kept cards within a day (lane 71738 row 2). */
async function rebuildHomePayload(u: UserDb, opts: { full?: boolean } = {}): Promise<HomePayload> {
  // The browser's last-published offset when we have it (written through by /api/sync from
  // the tz cookie), the fixed home zone otherwise. The hardcoded zone alone meant the
  // payload's buckets and every cookie-driven read on the same page could disagree the
  // moment the user wasn't in NY (audit 2026-08-19, T2.20).
  // The newest play id is read in the same wave and BEFORE the day reads: a play landing
  // mid-rebuild leaves the stamp behind the content (one wider read next time), never ahead.
  const client = await u.client();
  const [storedOffset, zone, maxRes, prior] = await Promise.all([
    getUserTzOffset(u),
    getUserTz(u),
    client.execute("SELECT MAX(id) AS maxId FROM plays"),
    opts.full ? null : getHomePayload(u).catch(() => null),
  ]);
  const maxId = maxRes.rows[0]?.maxId;
  const maxPlayId = maxId === null || maxId === undefined ? null : Number(maxId);
  const tzOffsetMinutes = payloadTzOffset(storedOffset, zoneOffsetMinutes(zone ?? HOME_TZ));
  const dayZone = payloadDayZone(zone, storedOffset);
  const [daily, allTime] = await Promise.all([
    windowedDaily(u, prior, dayZone, maxPlayId).then((d) => d ?? readDailyStats(u, dayZone, HOME_DAILY_DAYS)),
    // Already a single meta read off the primary, refreshed on write by recordPlays.
    getAllTimeStats(u),
  ]);
  // Write-path time, not a render — the day the payload's `initialDay` falls back to.
  const todayLocal = todayIn(dayZone);
  // Serial by necessity: which day Home opens on depends on which days have plays. It costs
  // one extra round trip HERE, once per sync that landed something, instead of on every load.
  const initialDay = daily[0]?.day ?? todayLocal;
  const initialTracks = await readPlaysByDay(u, initialDay, dayZone);
  const payload: HomePayload = {
    shape: HOME_PAYLOAD_SHAPE,
    builtAt: new Date().toISOString(),
    tzOffsetMinutes,
    dayZone,
    maxPlayId,
    daily,
    allTime,
    initialDay,
    initialTracks,
  };
  await setMeta(u, HOME_PAYLOAD_KEY, JSON.stringify(payload));
  return payload;
}

/** The stored payload, or null when there is none to serve — absent (nothing has synced into
 *  this store yet), unparseable, or written by a deploy with a different shape. Null is the
 *  caller's cue to compute inline and trigger a rebuild, never to render nothing. */
async function getHomePayload(u: UserDb): Promise<HomePayload | null> {
  const v = await getMeta(u, HOME_PAYLOAD_KEY);
  if (!v) return null;
  try {
    const p = JSON.parse(v) as HomePayload;
    return p?.shape === HOME_PAYLOAD_SHAPE ? p : null;
  } catch {
    return null;
  }
}

/** A stored payload of the current shape, whatever plays and offset it was built through. In the
 *  budget's economy and freeze a landing marks such a payload stale instead of rebuilding it (lane
 *  71738 row 5, sync/history.ts); homePayloadCurrent is false right after a landing, so it cannot
 *  tell "stored, behind" from "absent". One indexed meta row. */
async function hasHomePayload(u: UserDb): Promise<boolean> {
  const client = await u.client();
  const res = await client.execute({
    sql: `SELECT json_extract(value, '$.shape') AS shape FROM meta WHERE key = ?`,
    args: [HOME_PAYLOAD_KEY],
  });
  return !!res.rows[0] && String(res.rows[0].shape) === HOME_PAYLOAD_SHAPE;
}

/** Whether a payload of the current shape exists, was built over the newest stored play, AND
 *  was bucketed with the offset a rebuild would use now.
 *  Separate from getHomePayload() because the steady-state sync tick asks this every ~2 minutes
 *  and has no use for the body (~20KB over the funnel); json_extract answers it with the same one
 *  indexed meta row and a few bytes, and MAX(id) on the rowid is one b-tree edge row. The
 *  newest-play half is what repairs a sync cut off after its plays landed (finding 7994-2): its
 *  rerun inserts nothing, so only this sees the payload is behind. The offset half (finding
 *  70115-3) is what moves the day buckets after /api/sync stores a new browser offset (a trip)
 *  or the zone's DST changes, when no play lands; the stored offset and zone are two more meta
 *  rows by key, read in the same statement. The zone is the user's (`user_tz`, New York until a
 *  browser publishes one), as rebuildHomePayload reads it: against New York's offset a friend in
 *  Chicago (-360 to -300) was never current and rebuilt on every harvest (lane 71738 row 8). */
async function homePayloadCurrent(u: UserDb): Promise<boolean> {
  const client = await u.client();
  const res = await client.execute({
    sql: `SELECT json_extract(value, '$.shape') AS shape,
                 json_extract(value, '$.maxPlayId') AS built,
                 json_extract(value, '$.tzOffsetMinutes') AS builtOffset,
                 json_extract(value, '$.dayZone') AS builtZone,
                 (SELECT MAX(id) FROM plays) AS newest,
                 (SELECT value FROM meta WHERE key = 'user_tz_offset') AS storedOffset,
                 (SELECT value FROM meta WHERE key = 'user_tz') AS zone
          FROM meta WHERE key = ?`,
    args: [HOME_PAYLOAD_KEY],
  });
  const row = res.rows[0];
  if (!row || String(row.shape) !== HOME_PAYLOAD_SHAPE) return false;
  const stored = parseTzOffset(row.storedOffset === null ? null : String(row.storedOffset));
  const zone = row.zone === null ? null : String(row.zone);
  const named = zone && isZone(zone) ? zone : null;
  const want = payloadTzOffset(stored, zoneOffsetMinutes(named ?? HOME_TZ));
  if (row.builtOffset === null || Number(row.builtOffset) !== want) return false;
  // The zone the days were filed in (call 2 A): a zone published since moves every bucket.
  const wantZone = payloadDayZone(named, stored);
  if (row.builtZone === null || String(row.builtZone) !== String(wantZone)) return false;
  return row.newest === null || (row.built !== null && Number(row.newest) <= Number(row.built));
}

// ── The client-side search payloads ─────────────────────────────────────────────────────
// Home's search box matches in the BROWSER, not here. It used to send every keystroke to
// searchHistory(), whose `LIKE '%q%'` cannot use an index by construction (the note under "If
// a query is slow, count the rows it SCANS"), so each character paid a round trip plus a scan
// of `tracks` against the remote primary. What ships instead is two payloads, each fetched
// once per visit and filtered in memory:
//
//   LIBRARY — every track that sits in a playlist or in Liked Songs, as
//             [name, artist, image, album, playlists]. This is what makes the box search the
//             LIBRARY: a song you have never played is in here, and so is where it lives.
//   HISTORY — every played song as [name, artist, image, album, durationMs], plus every
//             individual play as [track, minute, source]. The counts, the times and the
//             expanded per-play list all come out of this, so a result row needs no follow-up
//             request to finish.
//
// The history half is no longer only a SEARCH payload: Home's day list derives from it too
// (den-home.tsx, "Days from memory"). Every play carries the minute it happened, so grouping
// those minutes into local days in the browser reproduces getPlaysByDay's answer for every day
// the payload has fully seen — and a day slide stops being a server action against a primary
// that is a ~70ms round trip away before it runs a query. That is what `durationMs` is doing in
// the track tuple: search never renders a length, the day list does. Adding a field here is
// therefore a UI decision as much as a search one — the whole rendered row must be present, or
// the derivation has to fall back to the server for the one column it lacks.
//
// They are SPLIT because they change at completely different rates. The library changes when a
// playlist does (a library rescan, at most every 30 min in normal mode, src/lib/budget/modes.ts);
// the history changes every time a song finishes.
// One payload would re-download the library — the big half — after every listen, which is
// exactly what the version key on the old single index was contorted to avoid.
//
// Each is self-contained (its own interned images/albums), so either one alone renders a
// complete row: if the library payload fails, search still answers over the history.
//
// IDENTITY, not track id. The client merges the two on lower(artist) + lower(name) — the same
// song identity `idx_tracks_artist_name` and the orphan rule use. Spotify hands the same song
// a different id in a playlist than in recently-played, so joining on id would report 338 of
// this store's 2,538 played-and-in-a-playlist songs as never played (counted 2026-08-06
// against data/replica.db, and it is why "is this played?" cannot be an id lookup).
//
// SIZES as served, measured 2026-08-06 by `bench-reads.mjs search` over 13,464 library
// identities (15,326 playlist memberships + 32 liked), 2,959 played identities and 7,050 plays:
//   library  raw 1,638,540 B, gzip 576,795 B, brotli 421,924 B  ← 304s on a repeat visit
//   history  raw   476,206 B, gzip 167,591 B, brotli 121,956 B  ← re-fetched after listening
// The `durationMs` slot (shape v2) is the only field added since: measured 2026-08-11 by
// rebuilding both variants of the history payload over a copy of data/replica.db (3,025 played
// identities, 7,330 plays), it costs +21,161 B raw (+4.3%), +11,870 B gzip (+7.0%) and
// +10,369 B brotli (+8.5%) — ~7 B per played song raw, and proportionally more compressed
// because six-digit durations are the highest-entropy thing in the body. That buys every day
// slide after the payload lands, so it is paid once per listening session against a round trip
// per day walked.
// So a cold visit downloads ~744 KB gzipped and a visit after a listening session ~168 KB —
// against 156,868 gzip for the played-only index this replaces, which also paid a round trip
// per query on top. The same bench times the builds against the primary: the library's member
// scan is 5,424.3ms median (4,773.8-6,646.2, n=5) and the history's 2,556.7ms (2,067.6-2,693.7)
// — both once per version change, and both a reason the client fetches on idle rather than on
// focus. The version reads are one indexed meta key each (42.9ms / 150.1ms, same run).
//
// The RAW figure is the one with a ceiling: a Vercel function response is capped at 4.5 MB, and
// at 122 B per identity the library payload has room for ~36,000 songs — 2.7x this store. The
// measured next lever is stripping the shared `https://i.scdn.co/image/` prefix off the
// interned art URLs (−16% raw, −1% gzip); deliberately not spent yet, because it bakes
// Spotify's CDN host into the payload format for bytes that are not yet scarce.
// Locally none of this is compressed at all — `next start` serves route handlers uncompressed
// (measured 2026-08-05); Vercel's edge compresses them, so gzip is the production number.
//
// Album art is in both payloads even though it is most of their weight, because WITHOUT it a
// result row paints as text against a grey square and reads as "still loading" no matter how
// fast the text was.

/** Interned string table — repeated art URLs, album names, playlist names and "From" labels
 *  are sent once and referenced by index. -1 means "none" (no art, no album, no source). */
function interner() {
  const values: string[] = [];
  const seen = new Map<string, number>();
  return {
    values,
    put(v: unknown): number {
      if (v == null || v === "") return -1;
      const s = String(v);
      const at = seen.get(s);
      if (at !== undefined) return at;
      seen.set(s, values.length);
      return values.push(s) - 1;
    },
  };
}

/** `image`/`album` index into the payload's interned tables; `playlists` holds indexes into
 *  LibraryIndex.playlists (empty for a track that is only in Liked Songs). */
export type LibraryTrack = [
  name: string,
  artist: string,
  image: number,
  album: number,
  playlists: number[],
];
export type LibraryIndex = {
  images: string[];
  albums: string[];
  playlists: string[];
  tracks: LibraryTrack[];
};

/** A played song. Same interning convention as LibraryTrack; newest play first.
 *
 *  `durationMs` is 0 when the store has no length for the track (the UI renders that as "—").
 *  It is NOT here for search — a result row never shows a length — but for Home's DAY list,
 *  which derives every day's rows from this payload in the browser and renders a Length
 *  column. Without it a derived day would have to leave that column empty, or fetch, which is
 *  the round trip the derivation exists to remove. It is one number per played SONG (not per
 *  play), so it is the cheapest field in the payload. */
export type HistoryTrack = [
  name: string,
  artist: string,
  image: number,
  album: number,
  durationMs: number,
];
/** One play: its HistoryIndex.tracks row, the UTC minute it happened (epoch minutes — the
 *  minute is all the UI ever renders), and its resolved "From" (index into
 *  HistoryIndex.sources, -1 when the play has none). A catalog play (context_type =
 *  'backfill', see NOT_BACKFILL) carries a fourth slot, 1: search keeps it, Home's day lists
 *  skip it as getPlaysByDay does. Real plays stay three slots, so the mark costs bytes only
 *  where there is a catalog. A real play that started before the minute it ended (play-day.ts
 *  startBackSec, over 0) is [t, m, s, 0, listenedS], as a segment's merged play, so Home files it on the day it
 *  started (shape v4; review of lane 72720, item 2). */
export type HistoryPlay = [track: number, minute: number, source: number, catalog?: 0 | 1, listenedS?: number];
export type HistoryIndex = {
  images: string[];
  albums: string[];
  sources: string[];
  tracks: HistoryTrack[];
  plays: HistoryPlay[];
};

/** The payload FORMATS, and part of each cache key — BUMP ONE with any change to the types
 *  above.
 *
 *  This is not defensive style, it is a bug that already shipped. Vercel's Data Cache outlives
 *  a deployment, and the key was (the cache function's key parts + a content version), neither
 *  of which moves when the SHAPE changes. So the deploy that added album art asked for a key
 *  whose entry had been written that morning by the previous deploy, got a cache HIT, and
 *  served the OLD shape — which the new route destructured into undefineds and shipped a body
 *  with no tracks at all. Every client that fetched it lost its index and fell back to the
 *  server for every keystroke. The ETags carry the token too, for the same reason one layer up
 *  (a browser holding the old body), and so does the browser's IndexedDB copy (search-cache.ts).
 *  Defined in search-shape.ts, which the browser can import. */
export { LIBRARY_INDEX_SHAPE, HISTORY_INDEX_SHAPE };

/** The library payload's version: `meta.library_seq`, bumped by the library writes (membership,
 *  order, a re-page's field refresh) and by nothing else (see the marker's note). NOT write_seq —
 *  that moves on every play, and this payload is the half that must survive a listening
 *  session in the browser cache.
 *
 *  STALENESS BOUND: it does not move for an in-place edit of a track's name, artist, album or art (a
 *  re-tag by Spotify, or a play sync refreshing a track's fields). Those are bounded to ~72h for a
 *  visitor who comes every UTC day, plus 24 h for each day away, by the cache entry's own `revalidate`
 *  (24 h), the stale body unstable_cache serves once (again at each later read until a refresh succeeds)
 *  after it lapses (the refresh lands after the answer; next 16.2.6 unstable-cache.js:193-201), and the
 *  ETag's daily bucket, which holds that body in the browser to the end of the UTC day (the bucket only
 *  re-validates the browser; the body it re-validates against is this entry).
 *
 *  Returns null when the store can't be read — the caller must serve uncached rather than
 *  mint cache entries under a guessed version (audit 2026-08-19, T2.4: a transient failure
 *  used to read as "0" and poison the "0"-keyed entry for a day). */
async function getLibraryIndexVersion(u: UserDb): Promise<string | null> {
  try {
    return (await getMeta(u, LIBRARY_SEQ_KEY)) ?? "0";
  } catch {
    return null;
  }
}

// ── The slow marker (`meta.slow_seq_pub`) ───────────────────────────────────────────────
// A published, at-most-every-10-min copy of write_seq, for the reads whose rebuild is
// EXPENSIVE and whose freshness is worth trading: the history search payload (~22K billed
// rows per rebuild) and the all-time list (~25K). Keyed on live write_seq, a listening
// session rebuilt both once per play — measured 2026-08-07 at ~60K billed rows per landed
// play, ~2M/hour of listening, which at August's remaining headroom was days from the
// quota block. On this marker they rebuild at most every 10 minutes: a new play appears
// in search and the all-time list up to 10 min late mid-session (the same staleness the
// all-time totals already accept), while the day strip and day views stay on the live
// marker and remain instant.
// Publish rule: move the published seq only when write_seq moved AND the published copy is
// ≥10 min old. Two instances racing the publish both write a valid seq — the loser costs
// one extra rebuild, never a wrong answer. If the live marker can't be read, return null
// like liveKey() — the caller runs uncached rather than guessing.
const SLOW_SEQ_MIN_MS = 10 * 60 * 1000;

async function slowSeq(u: UserDb): Promise<string | null> {
  const seq = await liveKey(u);
  if (seq === null) return null;
  try {
    return await slowSeqInner(u, seq);
  } catch {
    // Any store failure past the liveKey read must ALSO resolve to null (serve uncached),
    // or the null-version contract's failure branch is unreachable on the very failures it
    // exists for (wave-2 adversarial review, finding J).
    return null;
  }
}

async function slowSeqInner(u: UserDb, seq: string): Promise<string | null> {
  const raw = await getMeta(u, "slow_seq_pub");
  if (raw) {
    try {
      const pub = JSON.parse(raw) as { seq: string; at: number };
      if (pub.seq === seq || Date.now() - pub.at < SLOW_SEQ_MIN_MS) return pub.seq;
    } catch {
      /* republish below */
    }
  }
  // Re-read just before publishing: two instances racing here used to let the LOSER land a
  // lower seq with a newer stamp, which then served the superseded key for the whole window
  // (audit 2026-08-19, T2.18). A newer published seq wins; never publish backwards.
  const raced = await getMeta(u, "slow_seq_pub").catch(() => null);
  if (raced) {
    try {
      const pub = JSON.parse(raced) as { seq: string; at: number };
      if (Number(pub.seq) >= Number(seq)) return pub.seq;
    } catch {
      /* fall through to publish */
    }
  }
  await setMeta(u, "slow_seq_pub", JSON.stringify({ seq, at: Date.now() }));
  return seq;
}

/** The history payload's version: the slow marker (write_seq, published at most every
 *  10 min) — the rebuild is a full plays scan, so it must not run once per play. Null when
 *  the store can't be read: serve uncached, never mint entries under a guessed version. */
async function getHistoryIndexVersion(u: UserDb): Promise<string | null> {
  return slowSeq(u);
}

// LIVE-shaped cache (the section above): keyed on a content version, with the daily TTL as a
// garbage bound. So the scan below runs once per real change and every other request is free.
const libraryIndexCached = userCache(
  "library-index",
  (uid: Uid, dbName: string, _version: string, _shape: string) => readLibraryIndex(userDb(uid, dbName)),
  [LIBRARY_INDEX_SHAPE],
  { revalidate: FROZEN_TTL_S },
);
async function getLibraryIndex(u: UserDb, version: string | null): Promise<LibraryIndex> {
  // The shape token goes in BOTH the key parts and the arguments: key parts are the documented
  // cache key, and passing it as an argument as well means the identity holds even if a Next
  // version ever treats key parts as a namespace rather than as key material.
  // Null version = the store couldn't say what's current. Read fresh and DON'T cache:
  // an entry minted under a guessed key would be served to every later request that also
  // fails the version read (audit 2026-08-19, T2.4).
  return version === null
    ? readLibraryIndex(u)
    : libraryIndexCached(u.uid, await u.epoch(), u.dbName, version, LIBRARY_INDEX_SHAPE);
}

const historyIndexCached = userCache(
  "history-index",
  (uid: Uid, dbName: string, _version: string, _shape: string) => readHistoryIndex(userDb(uid, dbName)),
  [HISTORY_INDEX_SHAPE],
  { revalidate: FROZEN_TTL_S },
);
async function getHistoryIndex(u: UserDb, version: string | null): Promise<HistoryIndex> {
  // Same null contract as getLibraryIndex: fresh and uncached when the version is unknown.
  return version === null
    ? readHistoryIndex(u)
    : historyIndexCached(u.uid, await u.epoch(), u.dbName, version, HISTORY_INDEX_SHAPE);
}

async function readLibraryIndex(u: UserDb): Promise<LibraryIndex> {
  const client = await u.client();
  // Driven from playlist_tracks (15k index entries, one seek per member) rather than from
  // `tracks` with an EXISTS filter, which makes the planner scan all 15,000 track rows and
  // then probe membership per row. Rows scanned is the cost — and was what Turso billed.
  const [memberRes, savedRes, listRes] = await Promise.all([
    client.execute(
      `SELECT pt.playlist_id AS pid, t.name AS name, t.artist AS artist,
              t.album AS album, t.album_image AS image
       FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id`,
    ),
    client.execute(
      `SELECT t.name AS name, t.artist AS artist, t.album AS album, t.album_image AS image
       FROM saved_tracks s JOIN tracks t ON t.id = s.track_id`,
    ),
    client.execute("SELECT id, name FROM playlists"),
  ]);

  const images = interner();
  const albums = interner();
  const playlists = interner();
  // Only playlists we can NAME: playlist_tracks can outlive its playlist row between a delete
  // and the purge, and a membership we cannot label is one the UI could not render anyway.
  const named = new Map<string, number>();
  for (const r of listRes.rows) named.set(String(r.id), playlists.put(r.name));

  const tracks: LibraryTrack[] = [];
  const at = new Map<string, number>();
  const add = (r: Row): number => {
    const key = `${String(r.artist).toLowerCase()}\n${String(r.name).toLowerCase()}`;
    const hit = at.get(key);
    if (hit !== undefined) return hit;
    at.set(key, tracks.length);
    return (
      tracks.push([
        String(r.name),
        String(r.artist),
        images.put(r.image),
        albums.put(r.album),
        [],
      ]) - 1
    );
  };
  for (const r of memberRes.rows) {
    const membership = tracks[add(r)][4];
    const pl = named.get(String(r.pid));
    // The same song can sit in a playlist under two ids (Spotify's re-issues), and in several
    // playlists — both collapse here, so a playlist is listed once per song.
    if (pl !== undefined && pl >= 0 && !membership.includes(pl)) membership.push(pl);
  }
  for (const r of savedRes.rows) add(r);
  // The three reads' rows size their cost directly: each membership and each saved track with
  // its tracks probe, and the playlists list.
  afterResponse(() =>
    ledgerAdd(
      "library_payload",
      libraryPayloadRebuildRows(memberRes.rows.length, savedRes.rows.length, listRes.rows.length),
    ),
  );
  return {
    images: images.values,
    albums: albums.values,
    playlists: playlists.values,
    tracks,
  };
}

async function readHistoryIndex(u: UserDb): Promise<HistoryIndex> {
  const client = await u.client();
  // A full plays scan, so it is deliberately off every render path: it runs once per version
  // of the history payload and the browser filters that payload from then on.
  const res = await client.execute(
    `SELECT t.name AS name, t.artist AS artist, t.album AS album, t.album_image AS image,
            t.duration_ms AS durationMs,
            p.played_at AS playedAt, ${sourceExpr("p", "c")} AS source,
            NOT ${NOT_BACKFILL} AS catalog, p.listened_ms AS listenedMs
     FROM plays p JOIN tracks t ON t.id = p.track_id
       LEFT JOIN contexts c ON c.uri = p.context_uri
     WHERE ${NOT_SKIPPED}
     ORDER BY p.played_at DESC`,
  );
  const images = interner();
  const albums = interner();
  const sources = interner();
  const tracks: HistoryTrack[] = [];
  const at = new Map<string, number>();
  const plays = res.rows.map((r): HistoryPlay => {
    const key = `${String(r.artist).toLowerCase()}\n${String(r.name).toLowerCase()}`;
    let i = at.get(key);
    if (i === undefined) {
      at.set(key, (i = tracks.length));
      // 0, not null, for an unknown length: the tuple stays all-numbers after the two names,
      // which is what keeps the JSON small (`0` is one byte, `null` is four).
      tracks.push([
        String(r.name),
        String(r.artist),
        images.put(r.image),
        albums.put(r.album),
        Number(r.durationMs) || 0,
      ]);
    }
    const endMs = Date.parse(String(r.playedAt));
    const play: HistoryPlay = [i, Math.floor(endMs / 60000), sources.put(r.source)];
    const back = startBackSec(endMs, r.listenedMs as number | null);
    if (Number(r.catalog) === 1) play.push(1);
    // The seconds back to its start, so Home files it on the day it started (call 2 A; review of lane 72720, item 2), as a
    // segment's play carries them. A play at 0 (ruled 0 s, not yet ruled, or started in its end's minute) stays
    // three slots, filed by its end's minute as the store's SQL files it (COALESCE 0).
    else if (back > 0) play.push(0, back);
    return play;
  });
  // The scan reads every plays row; only the rows NOT_SKIPPED keeps came back and were probed,
  // so the size is the store's row count and the probes are the returned rows (70146-1). A
  // count from before an import can be below what came back; the scan read at least that.
  const returned = res.rows.length;
  ledgerAddLinear(u, "history_payload", (plays) =>
    historyPayloadRebuildRows(Math.max(plays, returned), returned),
  );
  return {
    images: images.values,
    albums: albums.values,
    sources: sources.values,
    tracks,
    plays,
  };
}

// ── The history in segments (multi-user PLAN §9.1, P3) ──────────────────────────────────
// GET /api/search/h/<segment> serves one segment (the wire types are history-segments.ts's): a
// UTC month's real, NOT_SKIPPED plays, or every catalog play, each body interned on its own as
// readHistoryIndex interns the single body. The browser keeps each segment and refetches those
// whose version or count moved in Home's manifest (getHistoryManifest), so a landed play costs
// the current month's rebuild instead of the whole history's.
//
// One snapshot per key (Codex review item 9, Dec 18): the body's epoch and version are read in
// the same read batch as its rows, and the cache keeps a body only under the key that names
// that epoch and version. A write that lands between the route's choice of version and the
// builder's read makes the snapshot name a newer version; that body is answered uncached and
// the next request caches it under its own key.
//
// Order: played_at DESC, then id DESC (the newest row first among equal stamps), the order a
// backward walk of idx_plays_played_at gives readHistoryIndex's `played_at DESC`.

/** The plays rows of one segment. A month is the half-open text range ['YYYY-MM', the next
 *  month), exactly the rows whose substr(played_at, 1, 7) is the month (segOf, the count
 *  step's grouping) whatever a stamp's form past its month, read through idx_plays_played_at.
 *  The catalog is every backfill row, read through the partial index idx_plays_catalog (schema
 *  step 3), whose WHERE this term must match. */
function segmentRange(segment: string): { where: string; args: string[] } {
  if (segment === SEGMENT_CATALOG) return { where: `p.context_type = 'backfill'`, args: [] };
  const y = Number(segment.slice(0, 4));
  const m = Number(segment.slice(5, 7));
  const next = m === 12 ? `${String(y + 1).padStart(4, "0")}-01` : `${segment.slice(0, 5)}${String(m + 1).padStart(2, "0")}`;
  return { where: `p.played_at >= ? AND p.played_at < ? AND ${NOT_BACKFILL}`, args: [segment, next] };
}

/** A seg_seq row's {v, n}, or null unless both are non-negative integers. */
function parseSegSeq(raw: unknown): { v: number; n: number } | null {
  try {
    const o = JSON.parse(String(raw)) as { v?: unknown; n?: unknown };
    const ok = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
    return ok(o.v) && ok(o.n) ? { v: o.v, n: o.n } : null;
  } catch {
    return null;
  }
}

/** One segment's body, uncached, from one read snapshot: its seg_seq row, store_epoch and rows.
 *  Null for a key that is not a segment or a segment with no seg_seq row. Throws when the row
 *  is not two integers or the epoch is missing (the route answers 503). */
async function readHistorySegment(u: UserDb, segment: string): Promise<HistorySegment | null> {
  if (!isSegmentKey(segment)) return null;
  const range = segmentRange(segment);
  const client = await u.client();
  const [metaRes, res] = await client.batch(
    [
      { sql: `SELECT key, value FROM meta WHERE key IN ('store_epoch', ?)`, args: [`seg_seq:${segment}`] },
      {
        sql: `SELECT t.name AS name, t.artist AS artist, t.album AS album, t.album_image AS image,
                     t.duration_ms AS durationMs, p.played_at AS playedAt,
                     ${sourceExpr("p", "c")} AS source, p.listened_ms AS listenedMs
              FROM plays p JOIN tracks t ON t.id = p.track_id
                LEFT JOIN contexts c ON c.uri = p.context_uri
              WHERE ${range.where} AND ${NOT_SKIPPED}
              ORDER BY p.played_at DESC, p.id DESC`,
        args: range.args,
      },
    ],
    "read",
  );
  let epoch: string | null = null;
  let raw: unknown;
  for (const r of metaRes.rows) {
    if (String(r.key) === "store_epoch") epoch = String(r.value);
    else raw = r.value;
  }
  if (raw === undefined) return null;
  const seq = parseSegSeq(raw);
  if (seq === null || epoch === null) throw new Error(`history segment ${segment}: unreadable seg_seq row or no store_epoch`);

  const images = interner();
  const albums = interner();
  const sources = interner();
  const tracks: HistoryTrack[] = [];
  const at = new Map<string, number>();
  const plays = res.rows.map((r): SegmentPlay => {
    const key = `${String(r.artist).toLowerCase()}\n${String(r.name).toLowerCase()}`;
    let i = at.get(key);
    if (i === undefined) {
      at.set(key, (i = tracks.length));
      tracks.push([String(r.name), String(r.artist), images.put(r.image), albums.put(r.album), Number(r.durationMs) || 0]);
    }
    const endMs = Date.parse(String(r.playedAt));
    return [i, Math.floor(endMs / 60000), sources.put(r.source), startBackSec(endMs, r.listenedMs as number | null)];
  });
  // A month reads its range (its n rows, skipped ones included, plus any catalog row dated in
  // it) and probes tracks and contexts per returned row; the catalog reads its n rows through
  // idx_plays_catalog (finding 71525-1).
  const returned = res.rows.length;
  afterResponse(() => ledgerAdd("history_segment", historySegmentRebuildRows(Math.max(seq.n, returned), returned)));
  return { v: `${epoch}.${seq.v}`, u: u.uid, seg: segment, n: seq.n, images: images.values, albums: albums.values, sources: sources.values, tracks, plays };
}

// The body a rebuild read when the store had moved past the version it was asked for, keyed by
// the error that rebuild throws, so getHistorySegment's catch answers it. Not on the error (lane
// 71771, finding 71761 F2): on a stale entry Next rebuilds in the background and logs what the
// callback throws (next 16.2.6 unstable-cache.js, `revalidating cache with key: ...`, err), and
// Node prints an Error's own properties, which put the user's album, art and context names in the
// function log. An entry goes with its error.
const movedSegments = new WeakMap<Error, HistorySegment | null>();

// Keyed by uid and epoch (userCache's key parts), the segment, its version and the shape token
// (key parts and arguments, as getLibraryIndex's note says). The epoch is an argument too: the
// builder checks its snapshot against the key it will be stored under.
const historySegmentCached = userCache(
  "history-segment",
  async (uid: Uid, dbName: string, epoch: string, segment: string, version: number, _shape: string) => {
    const body = await readHistorySegment(userDb(uid, dbName), segment);
    // Thrown, not returned: unstable_cache keeps whatever the callback returns.
    if (body?.v !== `${epoch}.${version}`) {
      const moved = new Error("history segment moved");
      movedSegments.set(moved, body);
      throw moved;
    }
    return body;
  },
  [HISTORY_SEGMENT_SHAPE],
  { revalidate: FROZEN_TTL_S },
);

/** A segment's body at `version` (its manifest row's `v`), cached under that version. When
 *  the store has moved past it (a write after the caller read the manifest, or a restore's
 *  new epoch), the current body is answered uncached; its `v` names what it holds. Null for a
 *  segment the store has no seg_seq row for. */
async function getHistorySegment(u: UserDb, segment: string, version: number): Promise<HistorySegment | null> {
  if (!isSegmentKey(segment)) return null;
  const epoch = await u.epoch();
  try {
    return await historySegmentCached(u.uid, epoch, u.dbName, epoch, segment, version, HISTORY_SEGMENT_SHAPE);
  } catch (e) {
    if (e instanceof Error && movedSegments.has(e)) return movedSegments.get(e) ?? null;
    throw e;
  }
}

async function getLastSync(u: UserDb): Promise<string | null> {
  return getMeta(u, "last_sync");
}

// The hourly health check's own mark (multi-user PLAN §7.10), in the admin's database: the
// last Turso pace verdict the daily chores recorded (`quota_pace`, {at, ahead}). Meta only: no
// marker bump. Which isolation events a check has reported is the app database's
// `events.alarmed` (Phase 2); when the chores last finished is `app_meta.daily_at` (Phase 3),
// which a cron tick reads too. Also the daily convention check's last result
// (`played_at_convention`, checkPlayedAtConvention), which the check turns red (lane 71784 F5).
export type HealthMark = "quota_pace" | "played_at_convention";
async function getHealthMarks(u: UserDb): Promise<Record<HealthMark, string | null>> {
  const [quota_pace, played_at_convention] = await Promise.all([getMeta(u, "quota_pace"), getMeta(u, "played_at_convention")]);
  return { quota_pace, played_at_convention };
}
async function setHealthMark(u: UserDb, key: HealthMark, value: string): Promise<void> {
  await setMeta(u, key, value);
}

// The once-a-day full context pass (unresolvedContextUris) is gated on this stamp;
// every other sync call uses the batch-bounded unseenContexts(). Epoch ms, 0 = never.
async function getContextsFullCheckAt(u: UserDb): Promise<number> {
  const v = await getMeta(u, "contexts_full_check_at");
  return v ? Number(v) || 0 : 0;
}
async function setContextsFullCheckAt(u: UserDb): Promise<void> {
  await setMeta(u, "contexts_full_check_at", String(Date.now()));
}

// ---- playlists (persistent library cache; avoids re-scanning Spotify per load) ----
export type StoredPlaylist = {
  id: string;
  name: string;
  ownerId: string | null;
  image: string | null;
  trackCount: number;
  /** Spotify's `public` flag (schema 4): true public, false not, null unknown. Only true counts as
   *  public: a linked friend sees only playlists the user owns that are public (docs/FRIENDS.md §4). */
  isPublic?: boolean | null;
  /** Spotify's `collaborative` flag (schema 4), same encoding; a friend never sees a collaborative
   *  playlist, even one marked public. */
  collaborative?: boolean | null;
  /** The list read's snapshot_id (Spotify's version of the playlist's songs). Not a column:
   *  storePlaylists keeps it in meta `public_snaps` for the owned playlists the list read reports
   *  public, and getStoredPlaylists never returns it (lane 72730). */
  snapshot?: string | null;
};
const publicCol = (v: boolean | null | undefined): number | null => (v === true ? 1 : v === false ? 0 : null);
const publicOf = (v: unknown): boolean | null => (v === null || v === undefined ? null : Number(v) === 1);

/** Stored tracks count as read before a list only when their `pltracks_at` is this much older than the
 *  list read's start: the two times can come from two machines' clocks (a Vercel function, the Zenbook). */
const LIST_CLOCK_SKEW_MS = 60_000;
const beforeList = (listedAt: string) => new Date(Date.parse(listedAt) - LIST_CLOCK_SKEW_MS).toISOString();
/** Whether tracks stamped `stamp` (`pltracks_at`) were read before the list whose read began at `listedAt`. */
export const readBeforeList = (stamp: string, listedAt: string): boolean => stamp < beforeList(listedAt);

/** Put before a `plsnap:<id>` value (lane 72764): the tracks were read after the playlist was seen at that
 *  snapshot, and nothing yet says they were read before it changed. It equals no snapshot, so no friend
 *  is served the playlist and a scan reads it again; unlike a deleted `plsnap`, the scan can still vouch
 *  for the stored tracks (vouchPlaylistTracks) when that read fails or is cut. */
export const UNVOUCHED = "?";

/** `public_snaps` as a map; empty when it is missing or does not parse. */
function parseSnaps(v: string | null): Map<string, unknown> {
  try {
    return new Map(Object.entries((JSON.parse(v ?? "{}") as Record<string, unknown> | null) ?? {}));
  } catch {
    return new Map();
  }
}

/** Replace the stored library with a fresh full scan (kept in native order). `listedAt`: an ISO time
 *  taken before the list was read from Spotify (lane 72751; below). */
async function storePlaylists(
  u: UserDb,
  incoming: StoredPlaylist[],
  meId: string | null,
  opts: { listedAt?: string } = {},
): Promise<void> {
  // /me/playlists is paged by offset, so a playlist created or followed mid-scan repeats an
  // entry on the next page; its second INSERT below would hit `id TEXT PRIMARY KEY` and abort
  // the whole sync. Keep the first copy of each id (finding 70116-1).
  const seen = new Set<string>();
  const rows = incoming.filter((r) => !seen.has(r.id) && !!seen.add(r.id));
  const client = await u.client();

  // Cheap change-probe (a read, never on a render path — this only runs in the background
  // library sync). Its verdict is three-way, not two-way (diffPlaylistList, store-diff.ts):
  // nothing moved / only artwork moved / the list itself moved. The two-way version — anything
  // but an exact match takes the full delete-all + reinsert — is what made this path the
  // dominant term of the whole quota crisis: rotating `mosaic.scdn.co` art meant "not an exact
  // match" nearly every hour.
  // (Per-playlist track changes are handled separately by the snapshot-gated loop in
  // syncLibrary; a song swap that leaves the count unchanged correctly doesn't rewrite the
  // list here.)
  // With it, the `public_snaps` the vet below compares against.
  const [cachedRes, oldSnapsRes] = await client.batch(
    [
      "SELECT id, name, owner_id AS ownerId, image, track_count AS trackCount, is_public AS isPublic, is_collab AS collaborative FROM playlists ORDER BY position",
      "SELECT value FROM meta WHERE key = 'public_snaps'",
    ],
    "read",
  );
  const cached = plainRows(cachedRes.rows) as unknown as PlaylistListRow[];
  const diff = diffPlaylistList(rows, cached);

  // Lane 72730: the snapshot_id each playlist this list reports public was listed at, in meta
  // `public_snaps` ({ id: snapshot }), written with the list in every tier below (no write when
  // unchanged). A friend is served a playlist's songs only when the stored tracks were read at that
  // snapshot (`plsnap:<id>`, friends/cross.ts): the list carries the public flag, the tracks read may
  // be older, and a playlist made public after a private-era edit keeps its private-era songs until
  // a scan re-reads them. A playlist listed public with no snapshot gets no entry.
  // Lane 72748: only playlists the user owns, the ones a friend can see and the only ones a scan reads
  // tracks for: a followed one's `plsnap`, dropped by a visit (storePlaylistTracks), never came back.
  const snaps: Record<string, string> = {};
  for (const r of rows) if (meId && r.ownerId === meId && r.isPublic === true && r.snapshot) snaps[r.id] = r.snapshot;
  const snapsStmt: InStatement = {
    sql: `INSERT INTO meta (key, value) VALUES ('public_snaps', :v)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE meta.value IS NOT excluded.value`,
    args: { v: JSON.stringify(snaps) },
  };
  // Lane 72751: an entry this write adds or changes can meet a `plsnap` already stored under the same
  // snapshot by a writer that read the snapshot before its tracks and did not confirm it (a playlist
  // page's visit). If those tracks were read before this list was, they are that version: the snapshot
  // was current on both sides of them. If after, the owner may have made the playlist private and added
  // to it in between, so that `plsnap` is marked UNVOUCHED here and the scan reads the playlist again.
  // `pltracks_at`, stamped after the tracks read, tells which; a missing one, or no `listedAt`, counts as after.
  // Lane 72764: only the entries that differ from the ones read above are looked up (all of them walked
  // cost a row each, on every scan); if another writer replaced those since, every entry is.
  const oldSnaps = oldSnapsRes.rows[0] ? String(oldSnapsRes.rows[0].value) : null;
  const was = parseSnaps(oldSnaps);
  const vetStmt: InStatement = {
    sql: `UPDATE meta SET value = '${UNVOUCHED}' || value WHERE key IN (
            SELECT 'plsnap:' || s.key
            FROM json_each(CASE WHEN (SELECT value FROM meta WHERE key = 'public_snaps') IS :old THEN :changed ELSE :v END) s
            WHERE EXISTS (SELECT 1 FROM meta r WHERE r.key = 'plsnap:' || s.key AND r.value = s.value)
              AND NOT EXISTS (SELECT 1 FROM meta w WHERE w.key = 'pltracks_at:' || s.key AND w.value < :before))`,
    args: {
      old: oldSnaps,
      changed: JSON.stringify(Object.fromEntries(Object.entries(snaps).filter(([id, at]) => was.get(id) !== at))),
      v: JSON.stringify(snaps),
      before: opts.listedAt ? beforeList(opts.listedAt) : "",
    },
  };
  // In this order: the first compares against the entries the second replaces.
  const snapsStmts = [vetStmt, snapsStmt];

  // ONE line, before any write path, naming the field that actually differed. The whole fix
  // rests on a claim about WHICH field moves hourly (artwork), and the only way to keep that
  // claim honest in production is to have the probe say so every time it fires: Vercel
  // captures stdout (`vercel logs`, about an hour of history). First differing field only — a dump
  // of 180 rows an hour is not a diagnostic.
  // A name or owner id change logs the field only: its values are a playlist's name and a
  // Spotify user id, which /privacy does not list among Vercel's logs (70532-2). The other
  // fields keep their values, so the artwork claim stays checkable.
  if (diff.firstDiff) {
    const { playlistId, field } = diff.firstDiff;
    console.log(
      JSON.stringify({
        tag: "storePlaylists-diff",
        firstDiff: field === "name" || field === "ownerId" ? { playlistId, field } : diff.firstDiff,
        idSetChanged: diff.idSetChanged,
        count: rows.length,
      }),
    );
  }

  // The me_id stamp, as a batchable statement — both write tiers below end with it, and no cached
  // read is derived from it, so it decides no marker bump. (Lane 72716: the `playlists_synced_at`
  // stamp written here at the start of every scan went; nothing read it since the friends' 6-hour
  // check moved to library.ts's stamps, docs/FRIENDS.md §3. Rows stored before stay unread.)
  const stampStmts: InStatement[] = [];
  if (meId) {
    stampStmts.push({ sql: UNIQUE_COUNT_ME_STMT, args: { me: meId } });
    stampStmts.push({
      sql: `INSERT INTO meta (key, value) VALUES ('me_id', :v)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      args: { v: meId },
    });
  }

  if (diff.tier === "unchanged") {
    // Meta only, so no marker bump: nothing a cached read serves moved.
    await client.batch([...stampStmts, ...snapsStmts], "write");
    return;
  }

  if (diff.tier === "image-only") {
    // Same playlists, same names, same owners, same counts, same order — only artwork URLs
    // rotated. That is not a structural change and must not be treated as one: no delete-all,
    // no reinsert, no purge, no full orphan pass. Just the rows whose image moved.
    //   • NO library_seq. The library search payload reads `SELECT id, name FROM playlists` and
    //     takes its art from `tracks` — playlist artwork is not in it — so this cannot make it
    //     stale, and its ETag carries a daily date bucket that bounds an in-place re-tag to ~72h
    //     for a daily visitor, 24 h more per day away, longer while the lapsed body is served again
    //     at each later read until a refresh succeeds (src/app/api/search/library/route.ts:42-47).
    //   • YES write_seq. The grid's cache entry (getStoredPlaylists) is keyed on the marker,
    //     and the rule at the top of this file is that any write to a table a cached read
    //     serves announces itself. An unannounced image update serves the old art until the
    //     entry's TTL expires.
    const stmts: InStatement[] = diff.imageChanges.map((c) => ({
      sql: "UPDATE playlists SET image = :image WHERE id = :id",
      args: { image: c.image, id: c.id },
    }));
    stmts.push(...stampStmts, ...snapsStmts, writeSeqStmt());
    await client.batch(stmts, "write");
    // The write moved the marker; drop this request's copy so the read that follows re-keys.
    dropWriteSeqCache(u);
    return;
  }

  const stmts: InStatement[] = [{ sql: "DELETE FROM playlists", args: [] }];
  rows.forEach((r, i) =>
    stmts.push({
      sql: `INSERT INTO playlists (id, name, owner_id, image, track_count, position, is_public, is_collab)
            VALUES (:id, :name, :ownerId, :image, :trackCount, :position, :isPublic, :collab)`,
      args: {
        id: r.id,
        name: r.name,
        ownerId: r.ownerId,
        image: r.image,
        trackCount: r.trackCount,
        position: i,
        isPublic: publicCol(r.isPublic),
        collab: publicCol(r.collaborative),
      },
    }),
  );
  // Drop cached tracks for playlists that no longer exist (deleted/unfollowed), so a
  // stale playlist can't keep feeding the library union. Runs after the re-insert
  // above, so the subquery sees the fresh list. Its index in the batch is kept because the
  // playlist ids it RETURNs are the orphan pass's scope below. It also drops rows of a
  // playlist that was in neither the cached nor the new list (cached by URL, Resume's cold
  // fetch, a store racing the rewrite that removed it), which is why the scope is what it
  // deleted and not the list diff (lane 1910's counterexample).
  const purgeAt = stmts.length;
  stmts.push({
    sql: `DELETE FROM playlist_tracks WHERE playlist_id NOT IN (SELECT id FROM playlists)
          RETURNING playlist_id`,
    args: [],
  });
  // And their snapshot/staleness markers — a leftover plsnap could make a playlist that
  // later reappears with the same snapshot_id skip its re-fetch against the purged cache.
  stmts.push({
    sql: `DELETE FROM meta WHERE key LIKE 'plsnap:%'
          AND substr(key, 8) NOT IN (SELECT id FROM playlists)`,
    args: [],
  });
  stmts.push({
    sql: `DELETE FROM meta WHERE key LIKE 'pltracks_at:%'
          AND substr(key, 13) NOT IN (SELECT id FROM playlists)`,
    args: [],
  });
  // And the playlist page's kept header of a playlist in no list (plhead:<id>, getPlaylistHeader),
  // which no statement dropped: one row for good per playlist opened by URL (lane 72734, item 5).
  // The next visit reads the header from Spotify again, as its tracks are.
  stmts.push({
    sql: `DELETE FROM meta WHERE key LIKE 'plhead:%'
          AND substr(key, 8) NOT IN (SELECT id FROM playlists)`,
    args: [],
  });
  stmts.push(...stampStmts, ...snapsStmts);
  // Reached only when the LIST really changed (the unchanged and image-only tiers above return
  // before this), so both bumps are unconditional here.
  stmts.push(writeSeqStmt(), librarySeqStmt());
  const results = await client.batch(stmts, "write");
  // ~640 rows_written and ~31K rows_read per rewrite at the calibration store; the ledger
  // accounts reads, so that is what the modeled figure carries (read-costs.ts states the write
  // half). Priced at this user's store, from the probe's rows already in hand: the probe read
  // `cached`, and the purge walks the memberships, estimated as the cached playlists' track
  // counts (finding 70146-3).
  const cachedMembers = cached.reduce((sum, p) => sum + (Number(p.trackCount) || 0), 0);
  afterResponse(() => ledgerAdd("playlist_rewrite", playlistRewriteRows(cachedMembers, cached.length)));
  // The verdict reads memberships and never `playlists`, and the purge is the only membership
  // write in this branch, so the plays that can flip are exactly those from a playlist it
  // deleted rows of. Nothing purged (a rename, a reorder, an added playlist, a removed one that
  // was never cached) → no pass. This replaced an unscoped pass that read 5,102,733 rows at
  // 21,950 plays (STORE_MIGRATION §3). Count the RETURNING rows, never rowsAffected: the file
  // client reports 0 for any statement that returns rows (@libsql/client sqlite3.js).
  const purgedIds = [...new Set(results[purgeAt].rows.map((r) => String(r.playlist_id)))];
  if (purgedIds.length > 0) {
    // Priced at this user's store: their plays (ledgerAddLinear) over their playlists before the
    // rewrite, never fewer than it purged, so the model stays at or under the full pass. The
    // calibration's playlist count is one store's (Rem's), not every user's.
    const playlists = Math.max(cached.length, purgedIds.length);
    ledgerAddLinear(u, "orphan_purge_pass", (plays) => orphanPurgePassRows(purgedIds.length, plays, playlists));
    await recomputeOrphanFlags(u, { playlistIds: purgedIds });
  }
  // The write moved the marker; drop this request's copy so the read that follows re-keys.
  dropWriteSeqCache(u);
}

// LIVE-keyed (see "Read caching"): the grid and the dock's panels both read this on every
// visit, and the list only moves when storePlaylists writes to `playlists` — its rewrite
// branch or its image-only branch, both of which bump the marker, so the next read is a
// different cache key. Its unchanged tier writes meta and nothing else, and bumps nothing.
const storedPlaylistsCached = userCache(
  "stored-playlists",
  (uid: Uid, dbName: string, _seq: string) => readStoredPlaylists(userDb(uid, dbName)),
  [],
  { revalidate: LIVE_TTL_S },
);
async function getStoredPlaylists(u: UserDb): Promise<StoredPlaylist[]> {
  const seq = await liveKey(u);
  return seq === null ? readStoredPlaylists(u) : storedPlaylistsCached(u.uid, await u.epoch(), u.dbName, seq);
}

async function readStoredPlaylists(u: UserDb): Promise<StoredPlaylist[]> {
  const client = await u.client();
  const res = await client.execute(
    `SELECT id, name, owner_id AS ownerId, image, track_count AS trackCount, is_public AS isPublic, is_collab AS collaborative
     FROM playlists ORDER BY position`,
  );
  return (plainRows(res.rows) as unknown as StoredPlaylist[]).map((p) => ({
    ...p,
    isPublic: publicOf(p.isPublic),
    collaborative: publicOf(p.collaborative),
  }));
}

/** Count of DISTINCT songs (by case-insensitive artist+title) in the playlists the user owns (meta
 *  me_id; every cached playlist while it is unknown) and Liked Songs — the "real" library size,
 *  collapsing the same song appearing in many playlists (or a playlist accidentally duplicated).
 *  A followed playlist's cached tracks do not count (Rem, Dec 23, 2026, call 25 C). It used to count
 *  every cached playlist_tracks row, and opening a followed playlist caches its tracks, so the count
 *  grew with each one opened (finding 70116-3). Home's search library (readLibraryIndex) still reads
 *  every cached playlist_tracks row, followed ones included, so the two sets differ.
 *
 *  Read from a cached meta value: computing it live is a multi-second DISTINCT scan over
 *  playlist_tracks against the remote store, and it was blocking every Home render. It's refreshed
 *  by recomputeUniqueSongCount() at the end of each library sync (when the underlying data
 *  actually changes). 0 until first cached — Home falls back to the raw track-count sum. */
async function getUniqueSongCount(u: UserDb): Promise<number> {
  const v = await getMeta(u, "unique_song_count");
  if (!v) return 0;
  // Stored as {n, seq} where seq is library_seq at compute time (plus `members`, the scan's
  // membership count, since lane 70200; only getLibraryTracks' charge reads it). The old trigger — "end of
  // each library sync" — missed every other writer of playlist_tracks (playlist deletes,
  // single-track removes, out-of-band stores that also suppress the next sync's snapshot
  // diff; audit 2026-08-19, T2.3). Now: serve the cached number instantly, and when the
  // library marker has moved since it was computed, kick a background recompute so the next
  // render is right. Never blocks a render.
  // `f` names the formula the count was taken by (UNIQUE_SONGS_FORMULA): a value without it, from the
  // formula before call 25 C or marked by a change of me_id (storePlaylists), is recounted the same way
  // (review of lane 72720, item 4: neither moves library_seq).
  try {
    const parsed = JSON.parse(v) as { n: number; seq: string | null; f?: number } | number;
    if (typeof parsed === "number") {
      // Legacy plain-number value: adopt it and refresh in the background. JSON.parse("3") is 3,
      // not a throw, so it lands here, not in the catch (finding 71284-1, lane 71323).
      kickUniqueRecompute(u);
      return Number.isFinite(parsed) ? parsed : 0;
    }
    const cur = await getMeta(u, LIBRARY_SEQ_KEY).catch(() => null);
    if (parsed.seq !== cur || parsed.f !== UNIQUE_SONGS_FORMULA) kickUniqueRecompute(u);
    return Number(parsed.n) || 0;
  } catch {
    // Not JSON: adopt what Number() reads of it and refresh in the background.
    kickUniqueRecompute(u);
    return Number(v) || 0;
  }
}

// The unique-song count's formula, stored with it as `f`: 2 = own playlists (meta me_id) plus Liked
// Songs (call 25 C); none = every cached playlist, before it. A change of me_id removes `f`
// (UNIQUE_COUNT_ME_STMT), since the count reads it.
const UNIQUE_SONGS_FORMULA = 2;
/** Marks the stored count for a recount when me_id is about to change to `:me`; run before the me_id write. */
const UNIQUE_COUNT_ME_STMT = `UPDATE meta SET value = json_remove(value, '$.f')
  WHERE key = 'unique_song_count' AND json_valid(value) AND json_type(value) = 'object'
    AND (SELECT value FROM meta WHERE key = 'me_id') IS NOT :me`;

// One background recompute per minute per instance: without a guard, a recompute whose
// setMeta the platform froze mid-flight left seq stale, and every later render kicked a
// fresh full DISTINCT scan (wave-2 adversarial review, finding C). A TIMESTAMP, not a
// boolean — a boolean frozen `true` by that same platform freeze would have silenced this
// path for the instance's whole lifetime (wave-3 adversarial review, M5); a timestamp
// self-heals after the window. Per (uid, db_name): one user's kick must not silence another's.
const uniqueRecomputeKickedAt = new Map<string, number>();
function kickUniqueRecompute(u: UserDb): void {
  const key = openKey(u.uid, u.dbName);
  if (Date.now() - (uniqueRecomputeKickedAt.get(key) ?? 0) < 60_000) return;
  uniqueRecomputeKickedAt.set(key, Date.now());
  // In after(), not `void`: a detached recount's ledger row (afterResponse, after the scan) came
  // once the reply was out and no after() queue held it, so it was lost (lane 71726).
  afterResponse(() => recomputeUniqueSongCount(u));
}

/** Run the expensive distinct-song scan once and cache it in meta. Called at the end of a
 *  library sync, not on render. Returns the fresh count. */
async function recomputeUniqueSongCount(u: UserDb): Promise<number> {
  // The library sync that calls this has just written, so this request's copy of the marker is
  // stale before the scan below even runs.
  dropWriteSeqCache(u);
  const client = await u.client();
  // Marker BEFORE the scan: if a write lands mid-scan, the stored seq is older than the
  // data and the next read re-kicks — the safe direction. Read after, a mid-scan bump
  // would label a pre-bump count as current.
  const seq = await getMeta(u, LIBRARY_SEQ_KEY).catch(() => null);
  // GROUP BY with a per-song count, not DISTINCT: SQLite plans a DISTINCT as this GROUP BY, so
  // the join and the rows it reads are the same, and the sum of `k` is the membership count
  // the cost is modeled from, learned without a second read (finding 70146-3). Every membership
  // is still walked, so `members` keeps its meaning (getLibraryTracks' charge reads it); a song
  // counts when one of its rows is in a playlist the user owns (meta me_id, as the page's `owned`
  // reads it) or in Liked Songs (call 25 C). With no me_id stored yet, own cannot be told from
  // followed, so every cached playlist counts, as before.
  const res = await client.execute(
    `SELECT COUNT(CASE WHEN mine = 1 THEN 1 END) AS n, coalesce(sum(k), 0) AS members,
            coalesce(sum(j), 0) - coalesce(sum(k), 0) AS saved FROM (
       SELECT lower(t.artist) AS a, lower(t.name) AS m, COUNT(x.pid) AS k, COUNT(*) AS j, MAX(x.mine) AS mine
       FROM (
         SELECT pt.track_id AS tid, pt.playlist_id AS pid,
                CASE WHEN (SELECT value FROM meta WHERE key = 'me_id') IS NULL THEN 1
                     ELSE EXISTS (SELECT 1 FROM playlists p WHERE p.id = pt.playlist_id
                                  AND p.owner_id = (SELECT value FROM meta WHERE key = 'me_id')) END AS mine
         FROM playlist_tracks pt
         UNION ALL
         SELECT s.track_id, NULL, 1 FROM saved_tracks s
       ) x JOIN tracks t ON t.id = x.tid
       GROUP BY a, m
     )`,
  );
  const n = res.rows[0] ? Number(res.rows[0].n) : 0;
  const members = res.rows[0] ? Number(res.rows[0].members) : 0;
  const saved = res.rows[0] ? Number(res.rows[0].saved) : 0;
  // The count returns one row, so the scan is modeled from the library's size, not from what
  // came back: this store's memberships and Liked Songs, never the calibration's.
  afterResponse(() => ledgerAdd("unique_song_count", uniqueSongCountRows(members, saved)));
  // `members` rides along for getLibraryTracks' charge (modeledLibraryMembers): the size of
  // the membership walk, recorded at no added read.
  await setMeta(u, "unique_song_count", JSON.stringify({ n, seq, members, f: UNIQUE_SONGS_FORMULA }));
  return n;
}

/** The membership count the last unique-song scan recorded, for a modeled cost only: one meta
 *  row, read off the awaited path. The calibration size until a scan has recorded it. */
async function modeledLibraryMembers(u: UserDb): Promise<number> {
  try {
    const v = await getMeta(u, "unique_song_count");
    const members = v ? (JSON.parse(v) as { members?: unknown }).members : undefined;
    // A recorded count wins even at 0: a library with no playlist memberships walks none. Only
    // a missing or non-numeric `members` (no scan yet, or a row from before lane 70200) falls
    // back (finding 70643-1).
    if (typeof members === "number" && Number.isFinite(members) && members >= 0) return members;
  } catch {
    /* keep the calibration default */
  }
  return CALIBRATION.libraryMembers;
}

/** One playlist's cached header row (name/owner/image/count) — used by the detail page so
 *  it doesn't load the entire library just to read a single row. */
async function getStoredPlaylist(u: UserDb, id: string): Promise<StoredPlaylist | null> {
  const client = await u.client();
  const res = await client.execute({
    sql: `SELECT id, name, owner_id AS ownerId, image, track_count AS trackCount
          FROM playlists WHERE id = :id`,
    args: { id },
  });
  const rows = plainRows(res.rows) as unknown as StoredPlaylist[];
  return rows[0] ?? null;
}

/** Insert one playlist row right after creating it on Spotify, so the grid shows it
 *  immediately instead of waiting for the next full library sync. position -1 sorts it
 *  first (Spotify also puts new playlists on top); the next full scan replaces the row
 *  with real data (mosaic image, true position). */
async function upsertStoredPlaylist(u: UserDb, p: StoredPlaylist): Promise<void> {
  const client = await u.client();
  // Batched with the marker bump so the row and its announcement land together.
  await client.batch(
    [
      {
        sql: `INSERT INTO playlists (id, name, owner_id, image, track_count, position, is_public, is_collab)
              VALUES (:id, :name, :ownerId, :image, :trackCount, -1, :isPublic, :collab)
              ON CONFLICT(id) DO UPDATE SET name = excluded.name,
                track_count = excluded.track_count`,
        args: { id: p.id, name: p.name, ownerId: p.ownerId, image: p.image, trackCount: p.trackCount, isPublic: publicCol(p.isPublic), collab: publicCol(p.collaborative) },
      },
      writeSeqStmt(),
      librarySeqStmt(),
    ],
    "write",
  );
  // The write moved the marker; drop this request's copy so the read that follows re-keys.
  dropWriteSeqCache(u);
}

async function getMeId(u: UserDb): Promise<string | null> {
  return getMeta(u, "me_id");
}

// ---- playlist tracks (cached per playlist so detail pages load instantly) ----
/** `pltracks_at:<id>`, written in every batch that changes the playlist's stored rows: the time, and a
 *  random part so two writes in one millisecond differ (lane 72748). storePlaylistTracks compares it to
 *  tell whether the rows moved after it read them. */
const tracksStampStmt = (playlistId: string): InStatement => ({
  sql: `INSERT INTO meta (key, value) VALUES (:k, :v)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  args: { k: `pltracks_at:${playlistId}`, v: `${new Date().toISOString()} ${crypto.randomUUID()}` },
});

/** Replace a playlist's cached track list (kept in playlist order). `snapshot` is the
 *  playlist's Spotify snapshot_id, stored so we can skip re-fetching when unchanged.
 *  Returns whether a song's duration arrived; `deferRefresh` leaves the totals refresh that
 *  follows an arrival to the caller (the library sync, which runs it once).
 *  Lane 72737 (review of 72730): `plsnap:<id>` is also what friends/cross.ts matches against the
 *  snapshot the list reported the playlist public at, so it must not name a version older than the
 *  tracks. Callers read the snapshot before the tracks (finding 70116-4), and an edit between the two
 *  leaves the tracks newer than it. `confirmed` says the caller read the same snapshot again after
 *  the tracks, so the tracks are that version. An unconfirmed snapshot is stored as before, except
 *  when it equals the playlist's `public_snaps` entry, which is the one case a friend would be served
 *  by it: then `plsnap` is stored UNVOUCHED, in this batch, and the next scan reads the playlist again or
 *  vouches for these tracks (lane 72766; it was deleted, which hid a playlist too long for a scan to read
 *  for good). `confirmed: false` says the second read answered another snapshot: `plsnap` is deleted. A
 *  write with no snapshot deletes it too (before, the old one stayed beside the new tracks).
 *  Lane 72748: two rules on top. The rows this diffs against are read before the batch, so another
 *  writer can commit in between, and the diff then leaves some of its rows in place; when the rows'
 *  stamp (`pltracks_at:<id>`) moved since the read, no snapshot names the result: `plsnap` is deleted,
 *  confirmed or not, and the next scan reads the playlist again. And a write that leaves every stored
 *  row as it was keeps a `plsnap` that already names them, where an unconfirmed one would mark it
 *  (lane 72764: an UNVOUCHED one too, still unvouched). */
async function storePlaylistTracks(u: UserDb, 
  playlistId: string,
  tracks: Track[],
  snapshot?: string,
  opts: { deferRefresh?: boolean; confirmed?: boolean } = {},
): Promise<boolean> {
  const client = await u.client();
  // Diff against the cache instead of delete-all + reinsert: the old full rewrite billed
  // ~3N row writes (N deletes + N track upserts + N inserts) every time a snapshot
  // changed, even for a one-song edit to a large playlist. Now an append writes only the
  // new tail, and only tracks whose fields actually changed get re-upserted.
  const cachedPosRes = await client.execute({
    // The rows' stamp in the same statement, so it is never newer than the rows.
    sql: `SELECT track_id AS trackId, added_at AS addedAt, (SELECT value FROM meta WHERE key = :at) AS stamp
          FROM playlist_tracks WHERE playlist_id = :pid ORDER BY position`,
    args: { pid: playlistId, at: `pltracks_at:${playlistId}` },
  });
  const cachedPos = plainRows(cachedPosRes.rows) as unknown as {
    trackId: string;
    addedAt: string | null;
    stamp: string | null;
  }[];
  const incoming: TrackFields[] = tracks.map((t) => ({
    id: t.id,
    name: t.title,
    artist: t.artist,
    uri: t.uri,
    album: t.album ?? null,
    albumImage: t.albumImage ?? null,
    durationMs: t.durationMs ?? null,
  }));
  const cachedTracks = await readCachedTracks(client, [...new Set(incoming.map((t) => t.id))]);

  const { changed, deleteFrom } = diffPositions(
    tracks.map((t) => ({ trackId: t.id, addedAt: t.addedAt ?? null })),
    cachedPos,
  );
  // First in the batch, so they see the rows and the stamp as they are before this write.
  const snapStmts = plsnapStmts(playlistId, snapshot, {
    confirmed: opts.confirmed,
    sameRows: changed.length === 0 && deleteFrom === null,
    seen: cachedPos.length > 0 ? { stamp: cachedPos[0].stamp } : null,
  });

  const toWrite = tracksNeedingWrite(incoming, cachedTracks);
  const stmts: InStatement[] = [...snapStmts, ...toWrite.map(trackUpsertStmt)];
  // The segments that already hold plays of a written track (P3, PLAN §9.1).
  stmts.push(...trackSegBumpStmts(toWrite.map((t) => t.id)));
  const renamed = identityChanges(incoming, cachedTracks);
  const arrived = durationArrivals(incoming, cachedTracks);
  stmts.push(...reopenVerdictStmts(arrived));
  for (const pos of changed) {
    const t = tracks[pos];
    stmts.push({
      sql: `INSERT INTO playlist_tracks (playlist_id, position, track_id, added_at)
            VALUES (:pid, :pos, :tid, :added)
            ON CONFLICT(playlist_id, position) DO UPDATE SET track_id = excluded.track_id,
              added_at = excluded.added_at`,
      args: { pid: playlistId, pos, tid: t.id, added: t.addedAt ?? null },
    });
  }
  if (deleteFrom !== null) {
    stmts.push({
      sql: "DELETE FROM playlist_tracks WHERE playlist_id = :pid AND position >= :from",
      args: { pid: playlistId, from: deleteFrom },
    });
  }
  // Everything queued after the snapshot is playlist_tracks/tracks; nothing cached is derived from
  // the two meta stamps (`plsnap`, `pltracks_at`), so a call that diffed to no changes announces nothing.
  const announced = stmts.length > snapStmts.length;
  if (announced) stmts.push(writeSeqStmt(), librarySeqStmt());
  // Membership for THIS playlist changed, so plays from it may flip orphan either way. The
  // re-judgment rides the batch with the snapshot above: if it fails, the snapshot is not
  // stored either and the next snapshot-gated sync redoes this playlist (finding 7994-4).
  const orphanAt = stmts.length;
  const orphanStmts = playlistOrphanStmts([playlistId]);
  stmts.push(...orphanStmts);
  // A renamed song can flip plays from any playlist. In the batch, after the `tracks` rows it
  // reads, so a cut-off call never commits the rename without it (70116-2). A rename is a
  // `tracks` write, so the batch already carries the write_seq bump that announces its flips.
  stmts.push(...identityOrphanStmts(renamed));
  stmts.push(tracksStampStmt(playlistId));
  const results = await client.batch(stmts, "write");
  // A verdict flipped with no membership write (one left stale earlier): the batch stamped no
  // write_seq, so announce it as recomputeOrphanFlags would; a steady re-store writes nothing.
  const flipped = results
    .slice(orphanAt, orphanAt + orphanStmts.length)
    .reduce((n, r) => n + r.rows.length, 0);
  if (flipped > 0 && !announced) await bumpWriteSeq(u);
  // A song's duration landed: re-rule the verdicts the batch re-opened.
  if (arrived.length > 0) {
    await recomputeSkipFlags(u);
    if (!opts.deferRefresh) await refreshAfterDurationArrivals(u);
  }
  // The write moved the marker; drop this request's copy so the read that follows re-keys.
  dropWriteSeqCache(u);
  return arrived.length > 0;
}

/** storePlaylistTracks's `plsnap:<id>` statements (its comment has the rules). `seen`: the rows' stamp at
 *  the diff read, null when there were no rows. `sameRows`: the write leaves every row as it was read. */
function plsnapStmts(
  playlistId: string,
  snapshot: string | undefined,
  o: { confirmed: boolean | undefined; sameRows: boolean; seen: { stamp: string | null } | null },
): InStatement[] {
  const k = `plsnap:${playlistId}`;
  const moved = o.seen
    ? "(SELECT value FROM meta WHERE key = :at) IS NOT :seen"
    : "EXISTS (SELECT 1 FROM playlist_tracks WHERE playlist_id = :pid)";
  const movedArgs: Record<string, string | null> = o.seen ? { at: `pltracks_at:${playlistId}`, seen: o.seen.stamp } : { pid: playlistId };
  if (!snapshot) {
    return o.sameRows
      ? [{ sql: `DELETE FROM meta WHERE key = :k AND ${moved}`, args: { k, ...movedArgs } }]
      : [{ sql: "DELETE FROM meta WHERE key = :k", args: { k } }];
  }
  if (o.confirmed === false) return [{ sql: "DELETE FROM meta WHERE key = :k", args: { k } }];
  const dropMoved: InStatement = { sql: `DELETE FROM meta WHERE key = :k AND ${moved}`, args: { k, ...movedArgs } };
  const upsert = (unless: string, args: Record<string, string | null>): InStatement => ({
    sql: `INSERT INTO meta (key, value) SELECT :k, :v WHERE NOT (${unless})
          ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    args: { k, v: snapshot, ...args },
  });
  if (o.confirmed) {
    return [upsert(moved, movedArgs), dropMoved];
  }
  // Whether the last stored list reports the playlist public at this very snapshot.
  const listed = `COALESCE((SELECT json_extract(value, :path) FROM meta WHERE key = 'public_snaps' AND json_valid(value)) = :v, 0)`;
  const args = { ...movedArgs, path: `$."${playlistId}"` };
  // Lane 72766: listed at it, the tracks are marked, not dropped. The caller read them after it saw this
  // snapshot, which is what the mark says, so a later sight of the same snapshot vouches for them.
  return [
    upsert(`${moved} OR ${listed}`, args),
    dropMoved,
    {
      sql: `INSERT INTO meta (key, value) SELECT :k, '${UNVOUCHED}' || :v WHERE ${listed} AND NOT (${moved})
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
            WHERE meta.value NOT IN (${o.sameRows ? ":v, " : ""}'${UNVOUCHED}' || :v)`,
      args: { k, v: snapshot, ...args },
    },
  ];
}

/** The Spotify snapshot_id of the cached tracks, if known (an UNVOUCHED one is not). */
async function getPlaylistSnapshot(u: UserDb, playlistId: string): Promise<string | null> {
  const v = await getMeta(u, `plsnap:${playlistId}`);
  return v?.startsWith(UNVOUCHED) ? null : v;
}

/** The stamp (`pltracks_at`) of tracks stored UNVOUCHED at `snapshot`, or null when they are not. */
async function getUnvouchedStamp(u: UserDb, playlistId: string, snapshot: string): Promise<string | null> {
  const client = await u.client();
  const r = await client.execute({
    sql: `SELECT w.value AS stamp FROM meta r CROSS JOIN meta w ON w.key = :at
          WHERE r.key = :k AND r.value = '${UNVOUCHED}' || :v`,
    args: { at: `pltracks_at:${playlistId}`, k: `plsnap:${playlistId}`, v: snapshot },
  });
  return r.rows[0] ? String(r.rows[0].stamp) : null;
}

/** Clears the UNVOUCHED mark: the caller saw the playlist at `snapshot` after the tracks stamped `stamp`
 *  were read, and they were read after it was first seen there, so they are that version. Writes
 *  nothing when the tracks were stored again since `stamp` was read. */
async function vouchPlaylistTracks(u: UserDb, playlistId: string, snapshot: string, stamp: string): Promise<boolean> {
  const client = await u.client();
  const r = await client.execute({
    sql: `UPDATE meta SET value = :v WHERE key = :k AND value = '${UNVOUCHED}' || :v
          AND (SELECT value FROM meta WHERE key = :at) = :stamp`,
    args: { v: snapshot, k: `plsnap:${playlistId}`, at: `pltracks_at:${playlistId}`, stamp },
  });
  return r.rowsAffected > 0;
}

/** The playlist page's header for a playlist with no stored row, as its one Spotify read answered
 *  it, so a later visit or a refresh does not read it again (review of lane 72721, item 5). Kept
 *  in `meta` under `plhead:<id>`, never in `playlists`, which is the library the grid lists. */
export type PlaylistHeader = { name: string; ownerId: string | null; image: string | null; trackCount: number };
async function getPlaylistHeader(u: UserDb, playlistId: string): Promise<PlaylistHeader | null> {
  const v = await getMeta(u, `plhead:${playlistId}`);
  if (v === null) return null;
  try {
    return JSON.parse(v) as PlaylistHeader;
  } catch {
    return null;
  }
}
async function storePlaylistHeader(u: UserDb, playlistId: string, header: PlaylistHeader): Promise<void> {
  await setMeta(u, `plhead:${playlistId}`, JSON.stringify(header));
}

/** Save queue's stray pairs (service.ts SaveQueueOpts.strays): the song uris an earlier walk that
 *  stopped before its end marker re-queued behind the sentinel, so the next walk skips each such
 *  pair instead of saving both as songs (lane 72734, item 2). Unreadable = none. */
async function getQueueStrays(u: UserDb): Promise<string[]> {
  try {
    const v = JSON.parse((await getMeta(u, "queue_strays")) ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
async function setQueueStrays(u: UserDb, uris: string[]): Promise<void> {
  if (uris.length > 0) await setMeta(u, "queue_strays", JSON.stringify(uris));
  else await (await u.client()).execute("DELETE FROM meta WHERE key = 'queue_strays'");
}

/** Every playlist's stored snapshot_id, in one statement over the `plsnap:` keys: the rescan
 *  reads them once instead of one getMeta per playlist (multi-user PLAN §7.7; ~110 serial
 *  reads for Rem's library, about half of a day's `meta` reads). */
async function getPlaylistSnapshots(u: UserDb): Promise<Map<string, string>> {
  const client = await u.client();
  const r = await client.execute("SELECT key, value FROM meta WHERE key LIKE 'plsnap:%'");
  return new Map(r.rows.map((x) => [String(x.key).slice("plsnap:".length), String(x.value)]));
}

/** A playlist's cached tracks in playlist order (empty if never cached). */
async function getPlaylistTracks(u: UserDb, playlistId: string): Promise<Track[]> {
  const client = await u.client();
  const res = await client.execute({
    sql: `SELECT t.id, t.name AS title, t.artist, t.uri, t.album,
            t.album_image AS albumImage, t.duration_ms AS durationMs, pt.added_at AS addedAt
          FROM playlist_tracks pt LEFT JOIN tracks t ON t.id = pt.track_id
          WHERE pt.playlist_id = :pid ORDER BY pt.position`,
    args: { pid: playlistId },
  });
  return plainRows(res.rows) as unknown as Track[];
}

// ---- what a linked friend may see (friends/cross.ts, docs/FRIENDS.md §4) ----
/** The playlists a friend may see, as `p`: owned, public (is_public 1; unknown is not public), not
 *  collaborative (an explicit 0), not one of the app's own Clean backups, and with stored tracks read at
 *  the snapshot the last stored list reported it public at (`public_snaps` against `plsnap:<id>`, lane
 *  72730): the list carries the flag and the tracks can be older, so a playlist edited while private and
 *  then made public holds its private era's songs until a scan reads them again.
 *  Lane 72751: every read of a friend's playlists or songs starts from this clause, so the check and the
 *  rows it vouches for are one statement and see one version of the store. Checked in a statement of its
 *  own, a private-era store landing before the tracks read was served. It starts from the few ids in
 *  `public_snaps` and finds the rest by key (CROSS JOIN pins that order), never reading all of `meta`.
 *  `entries`: that map, or one id's part of it. */
const friendVisible = (entries: string) => `
  FROM json_each(COALESCE((SELECT ${entries} FROM meta WHERE key = 'public_snaps' AND json_valid(value)), '{}')) s
    CROSS JOIN meta r ON r.key = 'plsnap:' || s.key AND r.value = s.value
    CROSS JOIN playlists p ON p.id = s.key AND p.is_public = 1 AND p.is_collab = 0
      AND p.owner_id = (SELECT value FROM meta WHERE key = 'me_id')
      AND substr(p.name, 1, length(:backup)) <> :backup`;
const FRIEND_VISIBLE = friendVisible("value");
const FRIEND_VISIBLE_ONE = friendVisible(`json_object(:pid, json_extract(value, '$."' || :pid || '"'))`);
// Only what compare and save use: no duration or added date.
const FRIEND_TRACK_COLS = `t.id, t.name AS title, t.artist, t.uri, t.album, t.album_image AS albumImage,
            p.position AS listPos, pt.position AS pos`;
/** How often getFriendVisibleTracks starts one playlist over before it gives up (READ_FAILED). */
const FRIEND_RESTARTS = 5;
/** Songs a statement of getFriendVisibleTracks returns at most. sqld refuses an answer over 10 MB
 *  (RESPONSE_TOO_LARGE; Turso's docs state no figure for its cloud); a song is about 450 bytes of JSON,
 *  and this leaves 2,000 for each. */
const FRIEND_PAGE = 5_000;
/** In list then playlist order. Sorted here, not in SQL: an ORDER BY bills every sorted row again
 *  (10,362 rows read against 6,962 on a local sqld, 40 playlists of 85 songs). */
function friendTracks(rows: ResultSet["rows"]): Track[] {
  type Row = Track & { listPos: number; pos: number | null; pid?: string; stamp?: null };
  return (plainRows(rows) as unknown as Row[])
    .filter((r) => r.pos !== null)
    .sort((a, b) => a.listPos - b.listPos || Number(a.pos) - Number(b.pos))
    .map(({ listPos: _l, pos: _p, pid: _i, stamp: _s, ...t }) => t);
}

/** The playlists a friend may see, in list order. */
async function getFriendVisiblePlaylists(u: UserDb): Promise<{ id: string; name: string; trackCount: number }[]> {
  const client = await u.client();
  const res = await client.execute({
    sql: `SELECT p.id, p.name, p.track_count AS trackCount, p.position AS pos ${FRIEND_VISIBLE}`,
    args: { backup: BACKUP_PREFIX },
  });
  const rows = [...res.rows].sort((a, b) => Number(a.pos) - Number(b.pos)); // not in SQL: friendTracks
  return rows.map((r) => ({ id: String(r.id), name: String(r.name), trackCount: Number(r.trackCount ?? 0) }));
}

/** The songs of every playlist a friend may see, in list then playlist order, repeats included.
 *  Lane 72764: FRIEND_PAGE songs a statement, each making the whole check again.
 *  Lane 72766: each also answers one row (no `pos`) for every playlist visible at that moment, so a
 *  playlist refused by a later page loses the songs earlier pages read: the answer holds only playlists
 *  the last statement saw visible. The primary key (playlist_id, position) walks one playlist at a time,
 *  so only a page's last one can be unfinished. It resumes at the next position while its rows' stamp
 *  (`pltracks_at`) stands; once it moved, positions may have shifted (a song removed) and the playlist is
 *  read again from its start. A finished playlist is not walked again. */
async function getFriendVisibleTracks(u: UserDb): Promise<Track[]> {
  const client = await u.client();
  const got = new Map<string, ResultSet["rows"]>();
  let part: { id: string; at: number; stamp: string | null } | null = null;
  for (let restarts = 0; ; ) {
    const from: Record<string, number> = {};
    for (const id of got.keys()) from[id] = id === part?.id ? part.at : -1; // -1: finished
    const page = await client.execute({
      sql: `WITH v AS MATERIALIZED (
              SELECT p.id, p.position, w.value AS stamp,
                CASE WHEN p.id = :part AND w.value IS NOT :stamp THEN 0
                  ELSE COALESCE(json_extract(:from, '$."' || p.id || '"'), 0) END AS start
              ${FRIEND_VISIBLE} LEFT JOIN meta w ON w.key = 'pltracks_at:' || p.id)
            SELECT p.id AS pid, p.stamp, NULL AS id, NULL AS title, NULL AS artist, NULL AS uri, NULL AS album,
              NULL AS albumImage, NULL AS listPos, NULL AS pos FROM v p
            UNION ALL
            SELECT * FROM (
              SELECT p.id AS pid, NULL AS stamp, ${FRIEND_TRACK_COLS}
              FROM v p CROSS JOIN playlist_tracks pt ON p.start >= 0 AND pt.playlist_id = p.id AND pt.position >= p.start
                LEFT JOIN tracks t ON t.id = pt.track_id
              LIMIT ${FRIEND_PAGE})`,
      args: { backup: BACKUP_PREFIX, from: JSON.stringify(from), part: part?.id ?? null, stamp: part?.stamp ?? null },
    });
    const visible = new Map<string, string | null>();
    for (const r of page.rows) if (r.pos === null) visible.set(String(r.pid), r.stamp === null ? null : String(r.stamp));
    for (const id of got.keys()) if (!visible.has(id)) got.delete(id);
    if (part && got.has(part.id) && visible.get(part.id) !== part.stamp) {
      if (++restarts > FRIEND_RESTARTS) throw new Error("a playlist kept changing while it was read");
      got.delete(part.id);
    }
    const songs = page.rows.filter((r) => r.pos !== null);
    for (const r of songs) {
      const id = String(r.pid);
      const rows = got.get(id);
      if (rows) rows.push(r);
      else got.set(id, [r]);
    }
    if (songs.length < FRIEND_PAGE) return friendTracks([...got.values()].flat());
    const last = songs[songs.length - 1];
    const id = String(last.pid);
    part = { id, at: Number(last.pos) + 1, stamp: visible.get(id) ?? null };
  }
}

/** One playlist's songs, or null when a friend may not see it (now, whatever an earlier read said). */
async function getFriendVisiblePlaylistTracks(u: UserDb, playlistId: string): Promise<Track[] | null> {
  const client = await u.client();
  const res = await client.execute({
    // LEFT JOIN: a visible playlist with no songs answers one row with no position.
    sql: `SELECT ${FRIEND_TRACK_COLS} ${FRIEND_VISIBLE_ONE}
            LEFT JOIN playlist_tracks pt ON pt.playlist_id = p.id
            LEFT JOIN tracks t ON t.id = pt.track_id`,
    args: { backup: BACKUP_PREFIX, pid: playlistId },
  });
  return res.rows.length === 0 ? null : friendTracks(res.rows);
}

// Just the ordered id/uri/name/artist — all Resume needs to map plays → positions and pick
// the offset track. Skips the album/image/duration/added-at columns `getPlaylistTracks`
// carries, which roughly halves the payload on large playlists (the read sits on Resume's
// critical path, right before the play command).
export type PlaylistTrackRef = { id: string; uri: string; title: string; artist: string; durationMs?: number | null };
async function getPlaylistTrackOrder(u: UserDb, playlistId: string): Promise<PlaylistTrackRef[]> {
  const client = await u.client();
  const res = await client.execute({
    sql: `SELECT t.id, t.uri, t.name AS title, t.artist, t.duration_ms AS durationMs
          FROM playlist_tracks pt LEFT JOIN tracks t ON t.id = pt.track_id
          WHERE pt.playlist_id = :pid ORDER BY pt.position`,
    args: { pid: playlistId },
  });
  return plainRows(res.rows) as unknown as PlaylistTrackRef[];
}

/** Drop one track from a playlist's cache (after a remove) so it doesn't reappear on
 *  the next render before the background refresh. With `position`, only that row goes
 *  (one copy of a repeated track); without it, every row of the uri. */
async function removeCachedPlaylistTrack(u: UserDb, 
  playlistId: string,
  uri: string,
  position?: number,
): Promise<void> {
  const client = await u.client();
  await client.batch(
    [
      {
        sql: `DELETE FROM playlist_tracks
              WHERE playlist_id = :pid AND track_id IN (SELECT id FROM tracks WHERE uri = :uri)
              ${position === undefined ? "" : "AND position = :pos"}`,
        args: position === undefined ? { pid: playlistId, uri } : { pid: playlistId, uri, pos: position },
      },
      {
        // COMPACT the positions after the delete. diffPositions treats the cached array's
        // INDEX as the position value, so a gap left by this delete made the next store
        // overwrite the wrong slot (a track silently vanished from the cache) or trim a
        // live row (audit 2026-08-19 wave 2, B1). One correlated-subquery renumber keeps
        // index === position, which is the invariant every diff consumer assumes.
        sql: `UPDATE playlist_tracks
              SET position = (SELECT COUNT(*) FROM playlist_tracks q
                              WHERE q.playlist_id = :pid AND q.position < playlist_tracks.position)
              WHERE playlist_id = :pid`,
        args: { pid: playlistId },
      },
      // A store that read the rows before this shift must not vouch for them after it (lane 72748).
      tracksStampStmt(playlistId),
      writeSeqStmt(),
      librarySeqStmt(),
    ],
    "write",
  );
  // The removed song's plays from this playlist lose their match (or, with the cache now
  // empty, the playlist becomes unverifiable): re-rule them now rather than at the next store.
  await recomputeOrphanFlags(u, { playlistIds: [playlistId] });
  // The write moved the marker; drop this request's copy so the read that follows re-keys.
  dropWriteSeqCache(u);
}

// ---- saved tracks (Liked Songs index; the other half of "the library") ----
/** Replace the stored Liked Songs with a fresh full list, in liked order, and stamp
 *  the cheap change-signals (count + newest added_at) used to skip future re-fetches.
 *  `signals`: Spotify's raw total and item 0's added_at in the probe's terms (savedTracksHead), taken
 *  by syncLibrary from the page-through's own first raw page, stamped as-is so the next probe
 *  compares like with like. Stamped from `tracks` instead, an item normTrack drops (a local file, an
 *  episode) made the two differ forever and every sync paged all of Liked Songs (finding 71012-1).
 *  Stamped from the earlier probe instead, a like landing between the probe and the page-through
 *  and undone before the next sync left the unliked song stored until the daily re-read (finding
 *  71051-1); from the first page, the stamp and the stored list describe the same moment when
 *  Liked fits one page (50 or fewer). For a longer list, pages 2..N are later reads than the
 *  stamped first page, each read by offset: a like or unlike made after page k is read, at a row
 *  on pages 1..k (above the next page to be read), shifts the pages after k, so a song can be
 *  skipped or read twice (stored once), an unchanged one included, and the list is stored as
 *  read. The next probe catches it only when the total or the top moves (finding 71053-2);
 *  otherwise the daily re-read does (finding 71058-1).
 *  Keyed by track and diffed without `position` (liked-diff.ts likedDiff): Spotify lists Liked
 *  newest first, so one like used to move every row's position and rewrite all N of them, though
 *  nothing reads `position` (multi-user PLAN §7.7, scale 3). Returns the saved_tracks rows written. */
async function storeSavedTracks(
  u: UserDb,
  tracks: Track[],
  opts: { signals?: { total: number; topAddedAt: string | null } } = {},
): Promise<number> {
  const { upserts, deletes } = likedDiff(
    tracks.map((t) => ({ trackId: t.id, addedAt: t.addedAt ?? null })),
    await readSavedRows(u),
  );
  const changed = new Set(upserts.map((r) => r.trackId));
  const sig = opts.signals ?? { total: tracks.length, topAddedAt: tracks[0]?.addedAt ?? null };
  // Every track read refreshes its fields (only the changed ones are written, tracksNeedingWrite).
  return storeSavedDiff(u, tracks.filter((t) => changed.has(t.id)), deletes, sig.total, sig.topAddedAt, tracks);
}

/** The stored Liked Songs as (track, added_at) pairs: what the scan's head read compares the
 *  newest page against (liked-diff.ts likedHead). */
async function readSavedRows(u: UserDb): Promise<LikedRow[]> {
  const client = await u.client();
  const r = await client.execute("SELECT track_id AS trackId, added_at AS addedAt FROM saved_tracks");
  return plainRows(r.rows) as unknown as LikedRow[];
}

/** Write a Liked Songs diff the scan already worked out: `upserts` (new likes, or a moved
 *  added_at) and `deletes` (unliked track ids), with the list's count and newest added_at as
 *  Spotify reported them. `fields`: the tracks whose name, artist, album, art and duration this
 *  write refreshes (default `upserts`); a full list passes every track it read, so a rename on a
 *  like whose (track, added_at) did not move still lands, with its identity pass (70116-2).
 *  Returns the saved_tracks rows written. */
async function storeSavedDiff(
  u: UserDb,
  upserts: Track[],
  deletes: string[],
  total: number,
  topAddedAt: string | null,
  fields: Track[] = upserts,
): Promise<number> {
  return writeSavedRows(u, upserts, deletes, [
    metaStmt("liked_total", String(total)),
    metaStmt("liked_top_added_at", topAddedAt ?? ""),
    metaStmt("saved_synced_at", new Date().toISOString()),
  ], fields);
}

/** One page of a Liked read that spans rescans (lane 71812, 71740 A5; liked-diff.ts LikedFill):
 *  its rows and deletes with the read's progress, in one batch, so a rescan cut after it resumes
 *  from here. At the list's end (`done`) the read's count and newest `added_at` are stamped as
 *  storeSavedDiff stamps them, and the progress goes. `fields`: as storeSavedDiff's, the page's
 *  every track, so a rename on a like that did not move still lands (70116-2). Returns the
 *  saved_tracks rows written. */
async function storeLikedFillPage(
  u: UserDb,
  upserts: Track[],
  deletes: string[],
  fill: LikedFill,
  done: boolean,
  fields: Track[] = upserts,
): Promise<number> {
  const meta: InStatement[] = done
    ? [
        metaStmt("liked_total", String(fill.total)),
        metaStmt("liked_top_added_at", fill.top ?? ""),
        metaStmt("saved_synced_at", new Date().toISOString()),
        { sql: "DELETE FROM meta WHERE key = 'liked_fill'", args: [] },
      ]
    : [metaStmt("liked_fill", JSON.stringify(fill))];
  return writeSavedRows(u, upserts, deletes, meta, fields);
}

/** The open Liked read, or null when none is open. A value that does not parse is no read: the
 *  next one starts from the top rather than every rescan throwing on it. */
async function getLikedFill(u: UserDb): Promise<LikedFill | null> {
  const v = await getMeta(u, "liked_fill");
  if (!v) return null;
  try {
    const f = JSON.parse(v) as LikedFill;
    return Number.isInteger(f.offset) && Array.isArray(f.tie) ? f : null;
  } catch {
    return null;
  }
}

async function writeSavedRows(
  u: UserDb,
  upserts: Track[],
  deletes: string[],
  meta: InStatement[],
  fields: Track[] = upserts,
): Promise<number> {
  const client = await u.client();
  const incoming: TrackFields[] = fields.map((t) => ({
    id: t.id,
    name: t.title,
    artist: t.artist,
    uri: t.uri,
    album: t.album ?? null,
    albumImage: t.albumImage ?? null,
    durationMs: t.durationMs ?? null,
  }));
  const cachedTracks = await readCachedTracks(client, [...new Set(incoming.map((t) => t.id))]);
  const toWrite = tracksNeedingWrite(incoming, cachedTracks);
  const stmts: InStatement[] = toWrite.map(trackUpsertStmt);
  // The segments that already hold plays of a written track (P3, PLAN §9.1).
  stmts.push(...trackSegBumpStmts(toWrite.map((t) => t.id)));
  const renamed = identityChanges(incoming, cachedTracks);
  const arrived = durationArrivals(incoming, cachedTracks);
  stmts.push(...reopenVerdictStmts(arrived));
  // `position` keeps its column and nothing reads it: a new row takes its index among this
  // write's rows, an existing one keeps whatever it had.
  upserts.forEach((t, i) => {
    stmts.push({
      sql: `INSERT INTO saved_tracks (track_id, added_at, position) VALUES (:tid, :added, :pos)
            ON CONFLICT(track_id) DO UPDATE SET added_at = excluded.added_at`,
      args: { tid: t.id, added: t.addedAt ?? null, pos: i },
    });
  });
  for (let i = 0; i < deletes.length; i += 500) {
    const chunk = deletes.slice(i, i + 500);
    stmts.push({
      sql: `DELETE FROM saved_tracks WHERE track_id IN (${chunk.map(() => "?").join(",")})`,
      args: chunk,
    });
  }
  // As in storePlaylistTracks: only the saved_tracks/tracks writes above feed a cached read,
  // so a diff that came back empty writes the meta statements below and announces nothing.
  if (stmts.length > 0) stmts.push(writeSeqStmt(), librarySeqStmt());
  // saved_tracks is not read by the orphan verdict, but a renamed song is. In the batch, as in
  // storePlaylistTracks, so the rename never commits without its re-judgment (70116-2).
  stmts.push(...identityOrphanStmts(renamed));
  stmts.push(...meta);
  await client.batch(stmts, "write");
  // A song's duration landed: re-rule the verdicts the batch re-opened. Not deferred to the
  // library sync's one refresh (storePlaylistTracks' `deferRefresh`): the Liked write returns its
  // row count, so it refreshes here, once per sync at most.
  if (arrived.length > 0) {
    await recomputeSkipFlags(u);
    await refreshAfterDurationArrivals(u);
  }
  // The write moved the marker; drop this request's copy so the read that follows re-keys.
  dropWriteSeqCache(u);
  return upserts.length + deletes.length;
}

/** The cheap Liked-Songs change-signals (count + newest added_at). */
async function getLikedSignals(u: UserDb): Promise<{ total: number; topAddedAt: string | null }> {
  const total = await getMeta(u, "liked_total");
  const top = await getMeta(u, "liked_top_added_at");
  return { total: total ? Number(total) : 0, topAddedAt: top || null };
}

async function getSavedSyncedAt(u: UserDb): Promise<string | null> {
  return getMeta(u, "saved_synced_at");
}

// ---- the library union (for clean): Liked Songs + every OWNED playlist's tracks ----
/** Every track you "own" — Liked Songs plus all tracks in playlists you own — as a
 *  flat list (deduping is left to the pure domain layer, which keys on artist+title).
 *  `exceptPlaylistId` excludes the clean target itself.
 *
 *  Other `Cleaned: …` playlists DO count as library: they're real playlists you listen to,
 *  so a song already kept in one cleaned playlist gets purged from later cleans (first clean
 *  wins). The single exception is the target's OWN output, `Cleaned: <exceptName>` — it holds
 *  exactly the songs this clean keeps, so counting it would make the reconcile pass treat
 *  those as "saved elsewhere" and empty the playlist it just made. Backups (`Dupes removed
 *  from: …`) are discard piles and never count. Reads entirely from the store. */
async function getLibraryTracks(u: UserDb, 
  exceptPlaylistId?: string,
  exceptName?: string,
  /** The target's own cleaned/backup playlist IDS, when the caller knows them (Phase 2).
   *  Exclusion by id is what actually holds: the name-based exclusion below breaks the
   *  moment the stored name and the derived name diverge — a rename between phases, or a
   *  Spotify-side length clamp — and the reconcile then reads its own output as "library"
   *  and empties the playlist it just made (audit 2026-08-19 wave 2, A1/A2). */
  exceptIds: string[] = [],
): Promise<Track[]> {
  const client = await u.client();
  const meId = await getMeId(u);
  const ex = [exceptPlaylistId ?? "", ...exceptIds.filter(Boolean)];
  const res = await client.execute({
    sql: `
      SELECT t.id, t.name AS title, t.artist, t.uri, t.album,
        t.album_image AS albumImage, t.duration_ms AS durationMs
      FROM saved_tracks st JOIN tracks t ON t.id = st.track_id
      UNION
      SELECT t.id, t.name AS title, t.artist, t.uri, t.album,
        t.album_image AS albumImage, t.duration_ms AS durationMs
      FROM playlist_tracks pt
        JOIN tracks t ON t.id = pt.track_id
        JOIN playlists p ON p.id = pt.playlist_id
      WHERE p.owner_id = :meId AND pt.playlist_id NOT IN (${ex.map((_, i) => `:ex${i}`).join(", ")})
        AND (:ownCleaned IS NULL OR p.name <> :ownCleaned)
        AND p.name NOT LIKE :backupLike`,
    args: {
      meId,
      ...Object.fromEntries(ex.map((id, i) => [`ex${i}`, id])),
      // The target's own cleaned output, excluded by exact name — the Phase-1 fallback for
      // the run where the cleaned playlist doesn't exist yet. With no target name there's
      // nothing to exclude → NULL, which turns the test off (a "" sentinel matched a playlist
      // named "", and a target named "" lost its own `Cleaned: ` exclusion; finding 70974-1).
      // Derived through cleanedName so the clamp matches what Spotify stores (wave-3, P1).
      ownCleaned: exceptName !== undefined ? cleanedName(exceptName) : null,
      backupLike: BACKUP_PREFIX + "%",
    },
  });
  // Charged inside the read (finding 70146-6): every membership row with its two probes, at
  // the count the last unique-song scan recorded, and the returned rows standing in for the
  // saved half (at least the saved count).
  const returned = res.rows.length;
  afterResponse(() =>
    modeledLibraryMembers(u).then((members) =>
      ledgerAdd("library_tracks", libraryTracksRows(members, returned)),
    ),
  );
  return plainRows(res.rows) as unknown as Track[];
}

async function getLibrarySyncedAt(u: UserDb): Promise<string | null> {
  return getMeta(u, "library_synced_at");
}
async function setLibrarySyncedAt(u: UserDb): Promise<void> {
  await setMeta(u, "library_synced_at", new Date().toISOString());
}
// `library_listed_at` (lane 72716): when the last scan that ended without an error, reaching the
// end or cut short at its deadline, began reading the playlist list it stored. Every such scan
// stored the list, each playlist's public flag with it, before it was cut, so a friend's view of
// the flags is no older than this; library.ts writes it. A scan that threw writes none.
async function setLibraryListedAt(u: UserDb, at: string): Promise<void> {
  await setMeta(u, "library_listed_at", at);
}
/** What a friend's view of this library counts its age from (friends/cross.ts): the later of the
 *  last complete scan's end and the last unfailed scan's list read; null when neither is stored.
 *  Both are toISOString() values, so the larger string is the later time. One meta read. */
async function getFriendScanAt(u: UserDb): Promise<string | null> {
  const client = await u.client();
  const res = await client.execute(
    "SELECT max(value) AS v FROM meta WHERE key IN ('library_synced_at', 'library_listed_at')",
  );
  const v = res.rows[0]?.v;
  return v == null ? null : String(v);
}

// The library scan's lease (multi-user PLAN §7.7, lane 71812, 71740 A6): `<epoch ms>:<holder>` in
// `library_scan_attempt_at`. The client's kick and the cron's rescan each take it before a scan and
// renew it as they go, so the two never scan one user at once, in one instance or two. A holder that
// stops renewing (its instance died) loses it `holdMs` after its last renewal.
const SCAN_LEASE_HOLDER = "substr(value, instr(value, ':') + 1)";
async function claimLibraryScan(u: UserDb, holder: string, now: number, holdMs: number): Promise<boolean> {
  const client = await u.client();
  const r = await client.execute({
    sql: `INSERT INTO meta (key, value) VALUES ('library_scan_attempt_at', :v)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value
          WHERE CAST(meta.value AS INTEGER) <= :stale`,
    args: { v: `${now}:${holder}`, stale: now - holdMs },
  });
  return r.rowsAffected === 1;
}
/** True while `holder` still holds the lease, now renewed to `now`. */
async function renewLibraryScan(u: UserDb, holder: string, now: number): Promise<boolean> {
  const client = await u.client();
  const r = await client.execute({
    sql: `UPDATE meta SET value = :v WHERE key = 'library_scan_attempt_at' AND ${SCAN_LEASE_HOLDER} = :h`,
    args: { v: `${now}:${holder}`, h: holder },
  });
  return r.rowsAffected === 1;
}
async function releaseLibraryScan(u: UserDb, holder: string): Promise<void> {
  const client = await u.client();
  await client.execute({
    sql: `DELETE FROM meta WHERE key = 'library_scan_attempt_at' AND ${SCAN_LEASE_HOLDER} = :h`,
    args: { h: holder },
  });
}
/** The browser's last-published tz offset (minutes to add to UTC), written through from the
 *  tzoffset cookie by /api/sync. Read by tzOffsetMinutes() as the no-cookie fallback and by
 *  rebuildHomePayload so write-path day buckets match the reader's. */
async function getUserTzOffset(u: UserDb): Promise<number | null> {
  const v = await getMeta(u, "user_tz_offset").catch(() => null);
  return parseTzOffset(v);
}
/** The stored `user_tz_offset` text as minutes, clamped to real zones; null when absent or not
 *  a number. Shared by getUserTzOffset and homePayloadCurrent, so the payload's staleness check
 *  reads the offset exactly as the rebuild does. */
function parseTzOffset(v: string | null): number | null {
  const n = v === null ? NaN : Number(v);
  return Number.isFinite(n) ? Math.max(-720, Math.min(840, Math.round(n))) : null;
}
/** Written only when it changes (multi-user PLAN §4.3): /api/sync publishes it on every call,
 *  and an unchanged value writes no row. True when it wrote. */
async function setUserTzOffset(u: UserDb, offsetMin: number): Promise<boolean> {
  return setMetaIfChanged(u, "user_tz_offset", String(Math.round(offsetMin)));
}

/** The browser's IANA zone (`user_tz`, PLAN §4.3, design C §3.3), published beside the offset:
 *  the Home payload buckets days in it and runs its DST check against it, so a friend in
 *  Chicago is not read as New York an hour off. Null until a browser has published one. */
async function getUserTz(u: UserDb): Promise<string | null> {
  const v = await getMeta(u, "user_tz").catch(() => null);
  // Intl's own spelling (lib/play-day.ts canonicalZone): the day reads' cache keys and the payload's dayZone.
  return v ? canonicalZone(v) : null;
}
/** Written only when it changes; a zone this runtime does not know is never stored. */
async function setUserTz(u: UserDb, zone: string): Promise<boolean> {
  return isZone(zone) && setMetaIfChanged(u, "user_tz", zone);
}
function isZone(z: string): boolean {
  if (z.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: z });
    return true;
  } catch {
    return false;
  }
}

// What the cron's /me/player probe last saw (multi-user PLAN §7.3, harvest-policy.ts), written
// only when the track or the play state changes, so a probe that changes nothing writes nothing.
// It replaces the single-user harvest gate's two stamps (`player_last_active`,
// `rp_last_harvest`), which nothing reads from Phase 3. Unreadable = none.
async function readProbe(u: UserDb): Promise<ProbeState | null> {
  const v = await getMeta(u, "probe");
  if (!v) return null;
  try {
    const p = JSON.parse(v) as ProbeState;
    return p?.v === 1 ? p : null;
  } catch {
    return null;
  }
}
async function writeProbe(u: UserDb, p: ProbeState): Promise<void> {
  await setMeta(u, "probe", JSON.stringify(p));
}

// The app-wide budget mode (src/lib/budget/, CAPACITY §6), in the app database's app_meta
// beside the cooldowns (multi-user PLAN §4.2: app-wide state is the app's, not a user's). The
// daily chores write it; the hot paths read it through a per-process memo of at
// most 10 minutes, so a change reaches every instance within 10 minutes for one meta read per
// instance per 10 minutes. Meta only: no marker bump.
const BUDGET_MODE_KEY = "budget_mode";
const BUDGET_MODE_MEMO_MS = 10 * 60_000;

/** null = never written (or not a mode). `maxAgeMs` 0 reads the store (the health check). A
 *  failed read answers the memo's value for another 10 minutes if there is one, renewed by each
 *  failed read, so a process keeps it through an outage of any length, else throws. */
export async function getBudgetMode(maxAgeMs = BUDGET_MODE_MEMO_MS): Promise<Mode | null> {
  const memo = g.__lbBudgetMode;
  if (memo && maxAgeMs > 0 && Date.now() - memo.at < maxAgeMs) return memo.mode;
  try {
    const v = await getAppMeta(BUDGET_MODE_KEY);
    const mode = isMode(v) ? v : null;
    g.__lbBudgetMode = { at: Date.now(), mode };
    return mode;
  } catch (e) {
    const cur = g.__lbBudgetMode;
    if (!cur || maxAgeMs === 0) throw e;
    g.__lbBudgetMode = { at: Date.now(), mode: cur.mode };
    return cur.mode;
  }
}
export async function setBudgetMode(mode: Mode): Promise<void> {
  await setAppMeta(BUDGET_MODE_KEY, mode);
  g.__lbBudgetMode = { at: Date.now(), mode };
}

// ---- preferences / background-job bookkeeping (meta-backed) ----
/** Whether "Clean" backs removed songs up to a separate playlist. Persisted globally
 *  (DB, so it follows the user across devices), defaulting to on. */
async function getCleanBackupPref(u: UserDb): Promise<boolean> {
  const v = await getMeta(u, "clean_backup_pref");
  return v === null ? true : v === "1";
}
/** Every play from a given playback context (e.g. a playlist URI), with its timestamp,
 *  oldest→newest. Resume uses the timestamps to scope to the most recent listening
 *  session, so an older/deeper run can't push the resume point past where you actually
 *  stopped this time. */
async function playedTracksInContext(u: UserDb, 
  contextUri: string,
): Promise<{ trackId: string; name: string | null; artist: string | null; playedAt: string }[]> {
  const client = await u.client();
  // Also return name/artist so callers can fall back to a name+artist match when the play's
  // track id doesn't line up with the playlist's stored id — Spotify hands the same song
  // different ids across a playlist vs. recently-played (track relinking / duplicate
  // releases), and an id-only match silently drops those plays.
  const res = await client.execute({
    sql: `SELECT p.track_id AS trackId, t.name AS name, t.artist AS artist, p.played_at AS playedAt
          FROM plays p LEFT JOIN tracks t ON t.id = p.track_id
          WHERE p.context_uri = :uri ORDER BY p.played_at ASC`,
    args: { uri: contextUri },
  });
  return plainRows(res.rows) as unknown as {
    trackId: string;
    name: string | null;
    artist: string | null;
    playedAt: string;
  }[];
}

/** A track row by song identity — lower(artist), lower(name), the same identity the
 *  orphan rule and the client-side search merge use — plus every named playlist any
 *  id-variant of the song sits in (Spotify hands the same song different ids across
 *  contexts). Feeds the search-row context menu, which has name+artist but no uri.
 *  All indexed: idx_tracks_artist_name for the row, idx_pltracks_track per id. */
async function findTrackWithPlaylists(u: UserDb, 
  name: string,
  artist: string,
): Promise<{
  track: {
    id: string;
    title: string;
    artist: string;
    uri: string;
    album: string | null;
    albumImage: string | null;
    durationMs: number | null;
  } | null;
  playlists: { id: string; name: string; uri: string }[];
}> {
  const client = await u.client();
  // INNER JOIN convention from the file header: equality on the identity index.
  const trackRes = await client.execute({
    sql: `SELECT id, name AS title, artist, uri, album, album_image AS albumImage,
            duration_ms AS durationMs
          FROM tracks WHERE lower(artist) = lower(:artist) AND lower(name) = lower(:name)
          ORDER BY id LIMIT 8`,
    args: { artist, name },
  });
  const rows = plainRows(trackRes.rows) as unknown as {
    id: string;
    title: string;
    artist: string;
    uri: string;
    album: string | null;
    albumImage: string | null;
    durationMs: number | null;
  }[];
  if (rows.length === 0) return { track: null, playlists: [] };
  const ids = rows.map((r) => r.id);
  // Each playlist with the variant it holds (its first, by position): a relinked song's ids
  // differ between places, and "Play from" starts the playlist at this uri, which must be one
  // the playlist holds (finding 71785-6). SQLite takes the bare track_id from the MIN row.
  const plRes = await client.execute({
    sql: `SELECT p.id, p.name, p.position, pt.track_id AS trackId, MIN(pt.position) AS at
          FROM playlist_tracks pt JOIN playlists p ON p.id = pt.playlist_id
          WHERE pt.track_id IN (${ids.map(() => "?").join(",")})
          GROUP BY p.id
          ORDER BY p.position`,
    args: ids,
  });
  const uriOf = new Map(rows.map((r) => [r.id, r.uri]));
  return {
    track: rows[0],
    playlists: (plainRows(plRes.rows) as unknown as { id: string; name: string; trackId: string }[]).map(
      ({ id, name: n, trackId }) => ({ id, name: n, uri: uriOf.get(trackId) ?? rows[0].uri }),
    ),
  };
}

/** Cached name for a playback context uri, tri-state: `undefined` = never cached (worth
 *  resolving), `null` = negative-cached (known-unresolvable — don't re-hit Spotify), string =
 *  the name. The distinction matters: collapsing NULL rows into a string made this return the
 *  literal "null" (String(null)), which the now-playing chip then displayed as a name. */
async function getContextName(u: UserDb, uri: string): Promise<string | null | undefined> {
  const client = await u.client();
  const res = await client.execute({
    sql: "SELECT name FROM contexts WHERE uri = ?",
    args: [uri],
  });
  if (!res.rows[0]) return undefined;
  return res.rows[0].name == null ? null : String(res.rows[0].name);
}

// ---- Spotify tokens (server-side source of truth) ----
// Stored here (not just in the JWT cookie) so a single refresh is shared across
// concurrent requests AND across serverless instances. Spotify's PKCE refresh
// token rotates on each use; reading the latest from here, plus the cross-instance
// lock below (used by auth.ts), avoids the "concurrent refresh with a stale token →
// invalid_grant → forced re-login" race.
export type SpotifyTokens = { accessToken: string; refreshToken: string; expiresAt: number };

// The Spotify OAuth token is a SINGLE global row, but local dev and the deployed prod app
// (plus the every-2-min cron) share ONE database. Spotify rotates the refresh token
// on every refresh, so if dev and prod use the same row they keep rotating each other's
// token out from under one another → `invalid_grant` → forced re-login (and the occasional
// Configuration error when it happens mid-callback). Namespacing the key by environment
// gives dev its own independent Spotify session while keeping the shared data DB, so a
// dev-server restart no longer logs you out. Prod keeps the canonical `spotify_tokens` key.
const SPOTIFY_TOKENS_KEY =
  process.env.NODE_ENV === "production" ? "spotify_tokens" : "spotify_tokens_dev";

/** Without `fromRefreshToken`, a plain upsert (sign-in). With it, the refresh's write: a
 *  compare-and-set that lands only while the row still holds the refresh token the refresh
 *  started from, so a logout's delete in between stays deleted and a new grant is kept (70117-2).
 *  With `null`, an insert that lands only while there is no row: the cookie-token migration's
 *  write after it read none, so a grant another request wrote in between is kept (70190-1). */
async function setSpotifyTokens(u: UserDb, t: SpotifyTokens, fromRefreshToken?: string | null): Promise<void> {
  if (fromRefreshToken === undefined) {
    await setMeta(u, SPOTIFY_TOKENS_KEY, JSON.stringify(t));
    return;
  }
  const client = await u.client();
  if (fromRefreshToken === null) {
    await client.execute({
      sql: "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING",
      args: [SPOTIFY_TOKENS_KEY, JSON.stringify(t)],
    });
    return;
  }
  await client.execute({
    sql: "UPDATE meta SET value = ? WHERE key = ? AND json_extract(value, '$.refreshToken') = ?",
    args: [JSON.stringify(t), SPOTIFY_TOKENS_KEY, fromRefreshToken],
  });
}

async function getSpotifyTokens(u: UserDb): Promise<SpotifyTokens | null> {
  const raw = await getMeta(u, SPOTIFY_TOKENS_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as SpotifyTokens;
  } catch {
    return null;
  }
}

/** Without `ifRefreshToken`, a bare delete (logout). With it, clearTokensIfStale's delete: it
 *  lands only while the row still holds that refresh token and is not fresh (`expiresAt` at or
 *  before `freshAfterS`), so a sign-in or refresh written after its read is kept (70967-1). */
async function clearSpotifyTokens(u: UserDb, ifRefreshToken?: string, freshAfterS?: number): Promise<void> {
  const client = await u.client();
  if (ifRefreshToken === undefined) {
    await client.execute({ sql: "DELETE FROM meta WHERE key = ?", args: [SPOTIFY_TOKENS_KEY] });
    return;
  }
  await client.execute({
    sql: "DELETE FROM meta WHERE key = ? AND json_extract(value, '$.refreshToken') = ? AND json_extract(value, '$.expiresAt') <= ?",
    args: [SPOTIFY_TOKENS_KEY, ifRefreshToken, freshAfterS ?? 0],
  });
}

// ---- cross-instance lock (meta-table mutex with TTL) ----
// Serverless has no shared process memory, so an in-process lock can't coordinate
// refreshes across instances. This is a best-effort distributed lock: an atomic
// compare-and-set on a `lock:<name>` row that only an expired/absent lock can win.
/** Try to take a short-lived cross-instance lock. Returns an owner token (pass it to
 *  releaseLock) on success, null if the lock is held. The owner check stops a holder
 *  that overran its TTL from releasing the lock someone else has since acquired. A
 *  re-sent acquire that finds the row already holding this call's token answers the owner. */
async function acquireLock(u: UserDb, name: string, ttlMs: number): Promise<string | null> {
  const client = await u.client();
  const now = Date.now();
  // Owner token = expiry + a nonce. A pure-expiry token is a function of (now, ttl), so
  // two acquisitions in the same millisecond minted the SAME token and one holder's
  // release could free the other's lock (wave-2 audit, B1). SQLite's CAST parses the
  // leading digits, so the expiry comparison below still works on the combined string.
  const exp = String(now + ttlMs);
  const owner = `${exp}:${Math.random().toString(36).slice(2, 10)}`;
  const res = await client.execute({
    sql: `INSERT INTO meta (key, value) VALUES (:k, :owner)
          ON CONFLICT(key) DO UPDATE SET value = :owner
          WHERE CAST(meta.value AS INTEGER) < :now`,
    args: { k: `lock:${name}`, owner, now },
  });
  if (res.rowsAffected > 0) return owner;
  // No row changed: either someone else holds the lock, or this is store-fetch's re-send of an
  // acquire that already ran and lost its answer, which finds this call's own unexpired owner.
  // Read the row back (one single-key meta read, this path only) and keep the lock if it is ours
  // (finding 70117-1).
  const held = await client.execute({ sql: "SELECT value FROM meta WHERE key = ?", args: [`lock:${name}`] });
  return held.rows.length > 0 && String(held.rows[0].value) === owner ? owner : null;
}

async function releaseLock(u: UserDb, name: string, owner: string): Promise<void> {
  const client = await u.client();
  await client.execute({
    sql: "DELETE FROM meta WHERE key = ? AND value = ?",
    args: [`lock:${name}`, owner],
  });
}

/** Build an upsert statement for a single meta key (for batching). */
function metaStmt(key: string, value: string): InStatement {
  return {
    sql: `INSERT INTO meta (key, value) VALUES (:k, :v)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    args: { k: key, v: value },
  };
}

/** setMeta that writes no row when the value is already there. True when it wrote. */
async function setMetaIfChanged(u: UserDb, key: string, value: string): Promise<boolean> {
  const client = await u.client();
  const r = await client.execute({
    sql: `INSERT INTO meta (key, value) VALUES (?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE meta.value IS NOT excluded.value`,
    args: [key, value],
  });
  return r.rowsAffected > 0;
}

// No write marker here: nothing cached is derived from `meta` (write-marker note).
async function setMeta(u: UserDb, key: string, value: string): Promise<void> {
  const client = await u.client();
  await client.execute({
    sql: `INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    args: [key, value],
  });
}

async function getMeta(u: UserDb, key: string): Promise<string | null> {
  const client = await u.client();
  const res = await client.execute({ sql: "SELECT value FROM meta WHERE key = ?", args: [key] });
  return res.rows[0] ? String(res.rows[0].value) : null;
}

// ---- the Home payload's stale mark (lane 71738 row 5) ----
// In economy and freeze (budget/modes.ts HOME_PAYLOAD_ON_READ) a harvest that lands plays writes
// this mark instead of rebuilding the payload, and Home's load rebuilds it before it paints. The
// mark's value is unique per write, so the load clears only the mark it rebuilt for: a harvest
// that marks again during that rebuild leaves its own mark for the next load.
const HOME_PAYLOAD_STALE_KEY = "home_payload_stale";

async function markHomePayloadStale(u: UserDb): Promise<void> {
  await setMeta(u, HOME_PAYLOAD_STALE_KEY, `${Date.now()}.${crypto.randomUUID()}`);
}

/** Home's payload, current: the stored one, rebuilt first when a harvest marked it stale. A
 *  failed rebuild answers the stored payload, which is what Home showed before the mark. Null
 *  as getHomePayload is null (Home then reads inline). */
async function getCurrentHomePayload(u: UserDb): Promise<HomePayload | null> {
  const [payload, mark] = await Promise.all([getHomePayload(u), getMeta(u, HOME_PAYLOAD_STALE_KEY)]);
  if (payload === null || mark === null) return payload;
  try {
    const fresh = await rebuildHomePayload(u);
    const client = await u.client();
    await client.execute({ sql: "DELETE FROM meta WHERE key = ? AND value = ?", args: [HOME_PAYLOAD_STALE_KEY, mark] });
    return fresh;
  } catch (e) {
    console.error("[home-payload] rebuild on read failed", e);
    return payload;
  }
}

// ---- Spotify API request log ----------------------------------------------------------
// Every outgoing Spotify call is recorded here (fire-and-forget from the HTTP client, so
// it never slows a request), so a 429 can be analysed after the fact: how many calls we
// made, from which SOURCE, over what window, and what wait Spotify demanded. Thirty days
// are kept: the quota-window table exists to compare a new ban against every PAST
// exhaustion point, and a 7-day TTL was quietly deleting that history (audit 2026-08-19,
// T2.17). Store is self-hosted — rows cost nothing. Retention is enforced by the daily
// chores (/api/cron/daily), not just the best-effort write-path counter below, which
// resets with every serverless instance.
const API_LOG_TTL_MS = 30 * 24 * 60 * 60 * 1000;
let apiLogWrites = 0;

export async function logSpotifyRequest(entry: {
  method: string;
  path: string;
  status: number;
  retryAfter: number | null;
  source?: string;
  /** The user whose token made the call (the Spotify client's owner). */
  uid?: string | null;
  /** A 429's `reason` (QUOTA_EXCEEDED); null otherwise. */
  reason?: string | null;
}): Promise<void> {
  // Store just the endpoint path (no host, no query string) — enough to see which calls
  // dominate, without bloating rows or storing query params.
  let p = entry.path;
  try {
    p = entry.path.startsWith("http") ? new URL(entry.path).pathname : entry.path.split("?")[0];
  } catch {
    /* keep the raw path */
  }
  // Successful now-playing polls ARE logged now (they used to be skipped to save Turso
  // row-writes): they are the app's dominant Spotify traffic, and a rate-limit analysis
  // that can't see the dominant source is blind (Rem, 2026-08-16). Self-hosted store —
  // the writes cost nothing in rows; each round trip costs Vercel CPU, so inside a metered
  // request the row rides the meter's flush (budget/telemetry-queue.ts, lane 71734 R2).
  const stmt: InStatement = {
    sql: `INSERT INTO api_log (ts, method, path, status, retry_after, source, user_id, reason)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [Date.now(), entry.method, p, entry.status, entry.retryAfter, entry.source ?? null, entry.uid ?? null, entry.reason ?? null],
  };
  // Prune occasionally rather than on every write.
  const prune = ++apiLogWrites % 256 === 0;
  if (deferTelemetry(stmt)) {
    if (prune) deferTelemetry(pruneApiLogStatement());
    return;
  }
  const client = await getTelemetryClient();
  await client.execute(stmt);
  if (prune) await pruneApiLog();
}

/** Per-source Spotify traffic over the trailing window — the interpretable rollup /usage
 *  renders: who is calling, how much, and how much of it Spotify refused. */
export type SpotifyCallSource = {
  source: string;
  calls: number;
  errors: number;
  rateLimited: number;
  lastTs: number;
};
export async function getSpotifyCallBreakdown(hours = 24): Promise<SpotifyCallSource[]> {
  const client = await getTelemetryClient();
  const res = await client.execute({
    sql: `SELECT COALESCE(source, 'untagged') AS source, COUNT(*) AS calls,
                 SUM((status >= 400 OR status = 0) AND status <> 429) AS errors,
                 SUM(status = 429) AS rateLimited, MAX(ts) AS lastTs
          FROM api_log WHERE ts > ? GROUP BY COALESCE(source, 'untagged')
          ORDER BY calls DESC`,
    args: [Date.now() - hours * 3600_000],
  });
  return plainRows(res.rows) as unknown as SpotifyCallSource[];
}

/** One window of api_log for the daily player reading (player-day.ts), exact re-sends counted
 *  once (the same time, method, path, status and user), as PLAN §7.1's measurements were. */
export async function readApiLogWindow(from: number, to: number): Promise<{ ts: number; path: string; status: number }[]> {
  const client = await getTelemetryClient();
  const res = await client.execute({
    sql: `SELECT DISTINCT ts, method, path, status, user_id FROM api_log WHERE ts >= ? AND ts < ?`,
    args: [from, to],
  });
  return res.rows.map((r) => ({ ts: Number(r.ts), path: String(r.path), status: Number(r.status) }));
}

// ── The recently-played daily quota ──────────────────────────────────────────────────────
// Spotify runs a per-endpoint DAILY budget on /me/player/recently-played for this app.
// Pinned from api_log on 2026-08-17: six penalty episodes (Aug 12–17), onset anywhere from
// 11 PM to 8 AM, but every one LIFTING at 10:46–10:51 AM ET — a daily reset (drifting about
// a minute later each day) — while the burst window was never close (peak 18 calls/30s
// against a per-30s limit). So the thing to track is calls per QUOTA DAY, not per minute:
// each window below is one reset-to-reset day; when a window contains a 429 on the endpoint,
// `callsBeforeBan` is that day's measured budget (observed 2026-08-12..17: bans landed in
// the ~400–700-calls range). Expectation under the harvest gate (cron/sync/route.ts):
// ~24 hourly backstops + ~30/hr while actually listening. A ban in a window where calls sat
// far below past `callsBeforeBan` values means the model is wrong, not the traffic — and
// `bySource` names whoever overran.
const RP_QUOTA_PATH = "/me/player/recently-played";
// The observed reset, expressed as a UTC anchor: 14:51 UTC = 10:51 AM EDT on 2026-08-17.
// It drifts ~+1 min/day, so window edges are approximate to a few minutes — fine for
// bucketing calls that arrive hours apart.
const RP_QUOTA_ANCHOR_MS = Date.UTC(2026, 0, 1, 14, 51);
const RP_QUOTA_DAY_MS = 24 * 3600_000;

export type QuotaWindow = {
  windowStart: number; // ms epoch of the window's (approximate) reset
  calls: number;
  rateLimited: number;
  bySource: { source: string; calls: number }[];
  banTs: number | null; // first 429 in the window, if any
  banRetryAfterS: number | null;
  callsBeforeBan: number | null; // the day's measured budget, when it was hit
};

export async function getRecentlyPlayedQuotaWindows(): Promise<QuotaWindow[]> {
  const client = await getTelemetryClient();
  // Bounded to the retention window and served by idx_api_log_path_ts — this used to be an
  // unbounded scan on an unindexed predicate, on the page whose subject is read cost.
  // The read starts at the first quota-day start inside the retention, so the day the cutoff
  // falls in is left out rather than listed with only its later calls (a low "banned at N";
  // finding 70117-3). Reading that day from its start would not make it whole: a prune at any
  // hour has deleted rows up to 30 days before it, which can be past that day's start.
  const cutoff = Date.now() - API_LOG_TTL_MS;
  const firstWholeDay =
    RP_QUOTA_ANCHOR_MS + Math.ceil((cutoff - RP_QUOTA_ANCHOR_MS) / RP_QUOTA_DAY_MS) * RP_QUOTA_DAY_MS;
  const res = await client.execute({
    sql: `SELECT ts, status, retry_after, COALESCE(source, 'untagged') AS source
          FROM api_log WHERE path = ? AND ts >= ? ORDER BY ts`,
    args: [RP_QUOTA_PATH, firstWholeDay],
  });
  const rows = plainRows(res.rows) as {
    ts: number;
    status: number;
    retry_after: number | null;
    source: string;
  }[];
  const windows = new Map<number, QuotaWindow & { sourceMap: Map<string, number> }>();
  for (const r of rows) {
    const ts = Number(r.ts);
    const idx = Math.floor((ts - RP_QUOTA_ANCHOR_MS) / RP_QUOTA_DAY_MS);
    let w = windows.get(idx);
    if (!w) {
      w = {
        windowStart: RP_QUOTA_ANCHOR_MS + idx * RP_QUOTA_DAY_MS,
        calls: 0,
        rateLimited: 0,
        bySource: [],
        banTs: null,
        banRetryAfterS: null,
        callsBeforeBan: null,
        sourceMap: new Map(),
      };
      windows.set(idx, w);
    }
    w.calls++;
    w.sourceMap.set(r.source, (w.sourceMap.get(r.source) ?? 0) + 1);
    if (Number(r.status) === 429) {
      w.rateLimited++;
      if (w.banTs === null) {
        w.banTs = ts;
        w.banRetryAfterS = r.retry_after == null ? null : Number(r.retry_after);
        w.callsBeforeBan = w.calls - 1; // everything sent before the wall
      }
    }
  }
  return [...windows.values()]
    .sort((a, b) => b.windowStart - a.windowStart)
    .map(({ sourceMap, ...w }) => ({
      ...w,
      bySource: [...sourceMap.entries()]
        .map(([source, calls]) => ({ source, calls }))
        .sort((a, b) => b.calls - a.calls),
    }));
}

const pruneApiLogStatement = (): InStatement => ({
  sql: `DELETE FROM api_log WHERE ts < ?`,
  args: [Date.now() - API_LOG_TTL_MS],
});

export async function pruneApiLog(): Promise<void> {
  const client = await getTelemetryClient();
  await client.execute(pruneApiLogStatement());
}

/** client_metrics had NO prune at all — unbounded growth with only the last 7 days ever
 *  read (audit 2026-08-19, T2.16). 30 days kept for post-hoc digging; the daily cron tick
 *  calls this alongside pruneApiLog. ISO-TEXT ts, so the cutoff is the same format. */
export async function pruneClientMetrics(): Promise<void> {
  const client = await getTelemetryClient();
  await client.execute({
    sql: `DELETE FROM client_metrics WHERE ts < ?`,
    args: [new Date(Date.now() - 30 * 86_400_000).toISOString()],
  });
}

/** Spotify-call counts (and how many were 429s) within recent windows, for understanding a
 *  throttle. `seconds` = how far back the window reaches. Reads the last minute of the log. */
export async function getApiLogSummary(): Promise<{
  windows: { seconds: number; calls: number; rateLimited: number }[];
}> {
  const client = await getTelemetryClient();
  const now = Date.now();
  const res = await client.execute({
    sql: `SELECT ts, status FROM api_log WHERE ts > ? ORDER BY ts DESC`,
    args: [now - 60_000],
  });
  const rows = res.rows.map((r) => ({ ts: Number(r.ts), status: Number(r.status) }));
  const windows = [1, 5, 10, 30, 60].map((seconds) => {
    const cutoff = now - seconds * 1000;
    const inWin = rows.filter((r) => r.ts >= cutoff);
    return {
      seconds,
      calls: inWin.length,
      rateLimited: inWin.filter((r) => r.status === 429).length,
    };
  });
  return { windows };
}

// ── The read-cost ledger (`usage_ledger`) ───────────────────────────────────────────────
// Continuous attribution for read cost. It was built against a metered quota — Turso reports
// ONE counter per organization and cannot say which read path spent it, which is how a month of
// burn went unattributed (docs/READ_QUOTA.md). While the store was self-hosted (2026-08-08 to
// 2026-10-16) it metered nothing, so the ledger was an efficiency instrument rather than a
// quota defence: it is the only thing that says which path a regression came from, and it is
// what the Turso fallback would need on day one. Since the 2026-10-16 move to Turso `lazyboy`
// it is a quota defence again as well. So every named read path records what it MODELS itself
// to cost as it runs — src/lib/read-costs.ts owns the model — and /api/cron/usage-check
// diffs a day's total against the platform counter, writing the platform number and the
// unexplained residual back into this same table.
//
// META-CLASS DATA, so the marker rules at the top of the file apply the way they do to
// api_log: it MUST NOT bump write_seq. Nothing cached is derived from usage_ledger, and this is
// written on essentially every request — a bump here would discard every cached read
// continuously, which is the exact cost the marker exists to avoid.
//
// IT MUST NEVER BREAK OR SLOW THE THING IT MEASURES. ledgerAdd swallows every error and
// every call site runs it after the response, `afterResponse(() => ledgerAdd(...))`, off the
// awaited path (the same contract as logSpotifyRequest; a bare `void` insert is lost when
// Vercel suspends the function, src/lib/after-response.ts). A missing attribution row is a hole in a diagnostic; an attribution
// row that throws, or that adds a round trip to a render, is an outage caused by the
// instrument. Where a call site already runs a `client.batch` write the ledger deliberately
// stays OUT of that batch: saving one round trip is not worth a ledger failure being able
// to fail a real write.
//
// Reader names are stable and few (see docs/READ_QUOTA.md "Continuous attribution" for the
// list). Two are reserved: `_platform_total` and `_residual` are written by the
// reconciliation, not by a read path, and `_platform_error` records a day the platform API
// could not be reached. The leading underscore is what distinguishes them, so a real reader
// must never start with one.

export type LedgerRow = { day: string; reader: string; calls: number; modeledRows: number };

/** The UTC calendar day — the ledger's bucket, and the day Turso's quota accounting used. */
function utcDay(at: number = Date.now()): string {
  return new Date(at).toISOString().slice(0, 10);
}

/** Charge one call of `reader` its modeled row cost against today (UTC). Fire-and-forget:
 *  callers use `afterResponse(() => ledgerAdd(...))`, and this never rejects. */
export async function ledgerAdd(reader: string, modeledRows: number): Promise<void> {
  try {
    const stmt: InStatement = {
      sql: `INSERT INTO usage_ledger (day, reader, calls, modeled_rows)
            VALUES (:day, :reader, 1, :rows)
            ON CONFLICT(day, reader) DO UPDATE SET
              calls = calls + 1,
              modeled_rows = modeled_rows + excluded.modeled_rows`,
      // `|| 0` also normalises a NaN cost — a broken model term must not write a NULL-ish
      // row that then poisons the day's SUM.
      args: { day: utcDay(), reader, rows: Math.round(modeledRows) || 0 },
    };
    // Inside a metered request the row rides the meter's flush (lane 71734 R2).
    if (deferTelemetry(stmt)) return;
    const client = await getTelemetryClient();
    await client.execute(stmt);
  } catch {
    /* attribution must never break its caller */
  }
}

/** Record an ABSOLUTE figure for a named day, replacing whatever was there. The
 *  reconciliation uses this rather than ledgerAdd: it writes a measured total for a day that
 *  is already closed, so a second run of the daily cron must overwrite the number, not add
 *  to it. `calls` still increments, so a re-run is visible. Never rejects. */
export async function ledgerSet(day: string, reader: string, modeledRows: number): Promise<void> {
  try {
    const client = await getTelemetryClient();
    await client.execute({
      sql: `INSERT INTO usage_ledger (day, reader, calls, modeled_rows)
            VALUES (:day, :reader, 1, :rows)
            ON CONFLICT(day, reader) DO UPDATE SET
              calls = calls + 1,
              modeled_rows = excluded.modeled_rows`,
      args: { day, reader, rows: Math.round(modeledRows) || 0 },
    });
  } catch {
    /* attribution must never break its caller */
  }
}

/** The last `days` days of the ledger, newest day first. A range seek on the primary key
 *  over a table with one row per (day, reader) — tens of rows, not a scan. */
export async function readLedger(days: number): Promise<LedgerRow[]> {
  const client = await getTelemetryClient();
  const cutoff = utcDay(Date.now() - Math.max(0, days - 1) * 86_400_000);
  const res = await client.execute({
    sql: `SELECT day, reader, calls, modeled_rows AS modeledRows FROM usage_ledger
          WHERE day >= :cutoff ORDER BY day DESC, reader ASC`,
    args: { cutoff },
  });
  return plainRows(res.rows) as unknown as LedgerRow[];
}

/** What the model says one day cost, across the real read paths only — the reserved
 *  `_`-prefixed rows are the reconciliation's own output and would otherwise be counted as
 *  spend. This is the left-hand side of the residual. */
export async function ledgerDayModeledTotal(day: string): Promise<number> {
  const client = await getTelemetryClient();
  const res = await client.execute({
    sql: `SELECT COALESCE(SUM(modeled_rows), 0) AS total FROM usage_ledger
          WHERE day = :day AND substr(reader, 1, 1) <> '_'`,
    args: { day },
  });
  return res.rows[0] ? Number(res.rows[0].total) || 0 : 0;
}

// ── The CPU meter and the daily budget record (src/lib/budget/, CAPACITY §6) ──────────────
// Telemetry like the ledger: meta-class, no marker bump. meterFlush is awaited only inside
// after() (request-meter.ts) and REJECTS on failure, so the meter keeps the counts for its
// next flush; the reads are the daily chores', /usage's and the health check's.

/** One flush: every pending (day, route, user) added to what is stored, and `queued`, the
 *  telemetry rows that rode this flush (budget/telemetry-queue.ts), in one batch. */
export async function meterFlush(rows: MeterSample[], queued: InStatement[] = []): Promise<void> {
  const client = await getTelemetryClient();
  const at = Date.now();
  await client.batch(
    [
      ...rows.map((r) => ({
        sql: `INSERT INTO cpu_meter (day, route, user_id, invocations, cpu_us, wall_ms, bytes, updated_at, steps, harvests, rescans)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(day, route, user_id) DO UPDATE SET
                invocations = invocations + excluded.invocations,
                cpu_us = cpu_us + excluded.cpu_us,
                wall_ms = wall_ms + excluded.wall_ms,
                bytes = bytes + excluded.bytes,
                updated_at = excluded.updated_at,
                steps = steps + excluded.steps,
                harvests = harvests + excluded.harvests,
                rescans = rescans + excluded.rescans`,
        args: [
          r.day,
          r.route,
          r.uid,
          r.invocations,
          Math.round(r.cpuUs),
          Math.round(r.wallMs),
          Math.round(r.bytes),
          at,
          r.steps ?? 0,
          r.harvests ?? 0,
          r.rescans ?? 0,
        ],
      })),
      ...queued,
    ],
    "write",
  );
}

/** The meter's sums from `fromDay` (a UTC day) on, and when it last wrote anything at all. */
export async function readMeter(
  fromDay: string,
): Promise<{ cpuUs: number; invocations: number; bytes: number; lastAt: number | null }> {
  const client = await getTelemetryClient();
  const res = await client.execute({
    sql: `SELECT COALESCE(SUM(cpu_us), 0) AS cpu, COALESCE(SUM(invocations), 0) AS inv,
                 COALESCE(SUM(bytes), 0) AS bytes, (SELECT MAX(updated_at) FROM cpu_meter) AS last
          FROM cpu_meter WHERE day >= ?`,
    args: [fromDay],
  });
  const r = res.rows[0];
  return {
    cpuUs: Number(r?.cpu) || 0,
    invocations: Number(r?.inv) || 0,
    bytes: Number(r?.bytes) || 0,
    lastAt: r?.last == null ? null : Number(r.last),
  };
}

export type BudgetDayRow = {
  day: string;
  dimension: string;
  used: number | null;
  projected: number | null;
  limit: number;
  mode: string;
  at: number;
};

/** A day's record, replacing any earlier run's for the same day. */
export async function recordBudgetDay(rows: BudgetDayRow[]): Promise<void> {
  const client = await getTelemetryClient();
  await client.batch(
    rows.map((r) => ({
      sql: `INSERT OR REPLACE INTO budget_days (day, dimension, used, projected, hard_limit, mode, at)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: [r.day, r.dimension, r.used, r.projected, r.limit, r.mode, r.at],
    })),
    "write",
  );
}

/** The latest day's record (empty before the first). */
export async function readBudgetDay(): Promise<BudgetDayRow[]> {
  const client = await getTelemetryClient();
  const res = await client.execute(
    `SELECT day, dimension, used, projected, hard_limit AS "limit", mode, at FROM budget_days
     WHERE day = (SELECT MAX(day) FROM budget_days) ORDER BY dimension`,
  );
  return plainRows(res.rows) as unknown as BudgetDayRow[];
}

/** One day's per-database readings (budget/db-usage.ts), replacing an earlier run's. */
export async function recordDbReadings(rows: (DbReading & { at: number })[]): Promise<void> {
  if (rows.length === 0) return;
  const client = await getTelemetryClient();
  await client.batch(
    rows.map((r) => ({
      sql: `INSERT OR REPLACE INTO budget_db_days (day, db, user_id, rows_read, rows_written, at)
            VALUES (?, ?, ?, ?, ?, ?)`,
      args: [r.day, r.db, r.uid, r.rows_read, r.rows_written, r.at],
    })),
    "write",
  );
}

/** The per-database readings of the UTC days `fromDay` through `toDay`. */
export async function readDbReadings(fromDay: string, toDay: string): Promise<DbReading[]> {
  const client = await getTelemetryClient();
  const res = await client.execute({
    sql: `SELECT day, db, user_id, rows_read, rows_written FROM budget_db_days
          WHERE day >= ? AND day <= ? ORDER BY day, db`,
    args: [fromDay, toDay],
  });
  return res.rows.map((r) => ({
    day: String(r.day),
    db: String(r.db),
    uid: r.user_id == null ? null : String(r.user_id),
    rows_read: Number(r.rows_read),
    rows_written: Number(r.rows_written),
  }));
}

// The linear terms in the cost model need the store's size: the plays table's ROW count,
// skipped and backfill rows included, because every scan they model reads those rows too
// (finding 70146-1). The once-a-day context pass counts it into meta `plays_rows`
// (countPlaysRows); the lookup reads that key and the cached all-time stats in one indexed
// statement (two meta rows), memoized briefly so attribution doesn't add a round trip to
// every instrumented call. Before the first daily count it falls back to the all-time play
// count (which leaves out skips and backfill, so it reads low), then to read-costs.ts's
// calibration size — a modeled cost must never block on a scan to learn how big a table is.
const STORE_SIZE_MEMO_MS = 60_000;
const PLAYS_ROWS_KEY = "plays_rows";
// Per (uid, db_name): each user's history has its own size.
// `tracks` is the all-time stats' unique tracks when the lookup read them (modeledPlaysPerTrack).
const storeSizeMemo = new Map<string, { at: number; plays: number; tracks?: number }>();

async function modeledPlaysCount(u: UserDb): Promise<number> {
  const key = openKey(u.uid, u.dbName);
  const memo = storeSizeMemo.get(key);
  if (memo && Date.now() - memo.at < STORE_SIZE_MEMO_MS) {
    return memo.plays;
  }
  let plays: number = CALIBRATION.plays;
  let tracks: number | undefined;
  try {
    const client = await u.client();
    const res = await client.execute({
      sql: "SELECT key, value FROM meta WHERE key IN (?, 'alltime_stats')",
      args: [PLAYS_ROWS_KEY],
    });
    const value = (k: string) => res.rows.find((r) => String(r.key) === k)?.value;
    const counts = value(PLAYS_ROWS_KEY);
    const stats = value("alltime_stats");
    const parsed = stats ? (JSON.parse(String(stats)) as AllTimeStats) : null;
    const counted = parsed ? Number(parsed.plays) : 0;
    tracks = parsed ? Number(parsed.uniqueTracks) : undefined;
    // A counted size wins even at 0; only a store never counted falls back (finding 70201-2).
    if (counts != null) plays = Number(counts);
    else if (counted > 0) plays = counted;
    else return plays;
  } catch {
    return plays; /* keep the calibration default */
  }
  // Only a size the store gave is memoized: the calibration fallback is not one, and the
  // all-time recompute's own charge looks the size up while that recompute is still writing
  // `alltime_stats` (lane 70200), so memoizing the fallback would size every linear charge of
  // the next minute off the calibration store.
  storeSizeMemo.set(key, { at: Date.now(), plays, tracks });
  return plays;
}

/** Plays rows per unique track, for the day read's `source` term (finding 70146-4): each
 *  song's subquery reads all of that song's plays, modeled at the store's average. 1 (one play
 *  a song, the old "once per output row") when the all-time stats were not read. */
async function modeledPlaysPerTrack(u: UserDb): Promise<number> {
  const plays = await modeledPlaysCount(u);
  const tracks = storeSizeMemo.get(openKey(u.uid, u.dbName))?.tracks ?? 0;
  return tracks > 0 ? plays / tracks : 1;
}

/** Share of plays carrying a playback context, from the calibration store (6,951 / 7,194).
 *  Sizes the `contexts` probe half of the daily full pass only when its row count failed. */
const CONTEXTED_PLAY_FRACTION = CALIBRATION.contextedPlays / CALIBRATION.plays;

/** The daily pass's row count: every plays row and the ones carrying a context, in one
 *  statement. Stores the count for modeledPlaysCount and charges the pass (its scan, its
 *  contexts probes, the count's own rows) at the exact sizes; a failed count charges the pass
 *  at the modeled size instead. Never rejects. */
async function countPlaysRows(u: UserDb): Promise<void> {
  let charge: number;
  try {
    const client = await u.client();
    const res = await client.execute(
      "SELECT COUNT(*) AS n, COUNT(context_uri) AS contexted FROM plays",
    );
    const n = Number(res.rows[0]?.n ?? 0);
    const contexted = Number(res.rows[0]?.contexted ?? 0);
    charge = contextsFullPassRows(n, contexted) + playsRowCountRows(n);
    // 0 too: an empty store's size is 0, not the calibration's (finding 70201-2).
    const k = openKey(u.uid, u.dbName);
    storeSizeMemo.set(k, { at: Date.now(), plays: n, tracks: storeSizeMemo.get(k)?.tracks });
    await setMeta(u, PLAYS_ROWS_KEY, String(n)).catch(() => {});
  } catch {
    const plays = await modeledPlaysCount(u);
    charge = contextsFullPassRows(plays, Math.round(plays * CONTEXTED_PLAY_FRACTION));
  }
  await ledgerAdd("contexts_full_pass", charge);
}

/** Ledger a cost that is LINEAR in history size, resolving the size off the awaited path so
 *  the caller pays nothing for it. Not async on purpose: the whole chain, including the
 *  size lookup, hangs off the returned-and-discarded promise. */
function ledgerAddLinear(u: UserDb, reader: string, cost: (plays: number) => number): void {
  afterResponse(() => modeledPlaysCount(u).then((plays) => ledgerAdd(reader, cost(plays))));
}

/** Ledger one whole sync call under `reader`, picking the steady or landed-play cost from
 *  what the sync actually inserted. Async so every call site can hand it to afterResponse()
 *  (the landed cost was linear in history size until the all-time recompute's term moved into
 *  its own read, lane 70200), and it never rejects.
 *
 *  `extraRows` is for a caller that does bounded reads of its own on top of the sync
 *  (refreshHistoryAction's head/delta check). Reads that have their OWN reader — the strip,
 *  a day, the all-time list — must not be passed here; they are already counted. */
async function ledgerSyncCall(u: UserDb, 
  reader: string,
  added: number,
  extraRows = 0,
): Promise<void> {
  try {
    const rows = added > 0 ? landedSyncTickRows() : STEADY_SYNC_TICK_ROWS;
    await ledgerAdd(reader, rows + extraRows);
  } catch {
    /* attribution must never break its caller */
  }
}

// ── Client performance metrics (`client_metrics`) ───────────────────────────────────────
// What the BROWSER measured, per real page load: ttfb/fcp/lcp, the app's own
// `performance.mark("lb:…")` marks, and how long the visit stayed visible. Append-only, one
// row per timing, posted in batches by /api/metrics (src/lib/metrics-client.ts collects
// them). It exists so "the home page feels slow" becomes a query instead of a memory.
//
// FENCED EXACTLY LIKE api_log: it MUST NOT bump write_seq. Nothing user-facing is versioned
// by this table, so a bump would only churn the LIVE cache keys and the history payload's
// ETag on every page view — the exact failure the marker rule at the top of the file exists
// to prevent.
//
// Volume is a handful of rows per page view on a single-user app, so the 7-day read below
// pulls its window ONCE and does everything in JS rather than carrying window functions — and
// one scan answers both shapes the usage page needs, which is the point: the page that watches
// the read budget must not scan this table twice to draw itself.
//
// TWO SHAPES, ONE SCAN. Per page: the p50/p95 of each timing, which says what the page usually
// is. Per OPEN: one row per time a page was opened, with each part's ms across the columns,
// which says whether THAT open at 3:41pm was slow. The percentile hides the bad one; the open
// list is where you see it.

export type ClientMetricInput = {
  session: string;
  page: string;
  event: string;
  value?: number | null;
  meta?: string | null;
  /** Browser-side observation time (ms epoch). Optional — old clients don't send it. */
  at?: number | null;
};

/** One event's distribution over the summary window. */
export type MetricStat = { n: number; p50: number; p95: number };

export type ClientMetricsPage = {
  page: string;
  views: number;
  avgVisitMs: number | null;
  /** `js-error` reports on this page in the window. A count, not a distribution: one throw is
   *  already the whole signal, and the message rides along in the row's `meta`. */
  errors: number;
  /** Keyed by event name; an event with no samples on this page is absent. */
  stats: Record<string, MetricStat>;
};

/** One page open: every part of it that reported, keyed by event name. This is the shape the
 *  usage page reads across — a row per open, a column per part. */
export type PageOpen = {
  page: string;
  /** The ts of the open's first row: the browser's observation time of its pageview since T1.8
   *  (metrics-client.ts stamps each event's `at`); an old client's row carries the beacon's
   *  arrival instead. Exact enough to find "the slow one at 3:41pm", which is its job. */
  at: string;
  /** `load` = the browser fetched the document; `nav` = an in-app link. Decided by whether the
   *  web vitals filed against it, which only happens for the view the document loaded. */
  kind: "load" | "nav";
  /** The page a `nav` open came FROM, when the click was seen. */
  from: string | null;
  errors: number;
  /** Event name → ms (unitless for `cls`). A part that didn't report is simply absent, which
   *  the page draws as `—` rather than as a zero. */
  parts: Record<string, number>;
};

/** One thrown error, verbatim: what the browser said, where, when. An error count alone is
 *  not interpretable — the message is the whole diagnosis. `kind` is who wrote the row:
 *  `server` = instrumentation.ts's `server-error`, `client` = a browser's `js-error`. A client
 *  can send any page and message, so the event name is the only thing that tells a server
 *  path's js-error from the server's own row (finding 8136-1). */
export type ClientError = { at: string; page: string; message: string; kind: "client" | "server" };

export type ClientLoadSpeed = { pages: ClientMetricsPage[]; opens: PageOpen[]; errors: ClientError[] };

/** The timing events the usage page charts. Anything else (a new `lb:` mark) still lands in
 *  the table — it just isn't summarised until it is named here. `inp` and `cls` are the two
 *  vitals that measure what LCP can't: how long the app took to answer a tap, and how much it
 *  moved under the reader; the rest are the app's own marks, one per visible part that has a
 *  timing of its own (src/lib/metrics-client.ts lists where each is made). */
export const SUMMARY_EVENTS = [
  "ttfb",
  "fcp",
  "lcp",
  "inp",
  "cls",
  "data-rendered",
  "history-ready",
  "index-idb",
  "dock-ready",
  "playlists-rendered",
  "now-playing-ready",
] as const;

const CLIENT_METRICS_WINDOW_MS = 7 * 86_400_000;
/** Per page, in the open list. Ten is what fits on screen and covers a sitting. */
const OPENS_PER_PAGE = 10;
/** How metrics-client.ts stamps the view an event belongs to, on the front of `meta`. */
const PV_TAG = "pv:";

/** Split a stored `meta` into the view id that owns the row and whatever the event itself put
 *  there. Rows written before the tag existed have no view — they still count in the
 *  percentiles, they just can't be grouped into an open. */
function splitMeta(raw: string | null): { pv: string; meta: string | null } {
  if (!raw || !raw.startsWith(PV_TAG)) return { pv: "", meta: raw };
  const bar = raw.indexOf("|");
  if (bar === -1) return { pv: raw.slice(PV_TAG.length), meta: null };
  return { pv: raw.slice(PV_TAG.length, bar), meta: raw.slice(bar + 1) };
}

/** Append a batch of reported timings. `ts` is the browser's OBSERVATION time when the event
 *  carries one — beacons only flush every so often (and always at pagehide), so arrival time
 *  stamped a whole sitting's opens and errors at the moment the tab closed (audit 2026-08-19,
 *  T1.8). The client clock is clamped to [now - 7d, now]: a skewed tab can neither file rows
 *  into next week nor before the read window. Events with no `at` keep the arrival stamp.
 *  No write_seq bump (see the section note). */
export async function recordClientMetrics(rows: ClientMetricInput[], uid: string | null = null): Promise<void> {
  if (rows.length === 0) return;
  const client = await getTelemetryClient();
  const now = Date.now();
  const arrival = new Date(now).toISOString();
  const stamp = (at: number | null | undefined): string => {
    if (typeof at !== "number" || !Number.isFinite(at)) return arrival;
    return new Date(Math.min(now, Math.max(now - CLIENT_METRICS_WINDOW_MS, at))).toISOString();
  };
  await client.batch(
    rows.map((r) => ({
      sql: `INSERT INTO client_metrics (ts, session, page, event, value, meta, user_id)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: [stamp(r.at), r.session, r.page, r.event, r.value ?? null, r.meta ?? null, uid],
    })),
    "write",
  );
}

/** Nearest-rank percentile over an unsorted sample (p as a fraction, e.g. 0.95). */
function percentile(values: number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[i];
}

/** The last 7 days of what the browser measured, in the two shapes the usage page draws (see
 *  the section note): `pages` = per-page percentiles, busiest first; `opens` = the most recent
 *  OPENS_PER_PAGE opens of each page, newest first, each with the ms of every part that
 *  reported. One scan of the window serves both. A friend's rows (a uid that is not
 *  `adminUid`) count only in `pages`, which is keyed by page template: none of their opens or
 *  error messages is listed (multi-user PLAN §6.2 layer 7, §12.2). */
export async function getClientLoadSpeed(adminUid: string): Promise<ClientLoadSpeed> {
  const client = await getTelemetryClient();
  const cutoff = new Date(Date.now() - CLIENT_METRICS_WINDOW_MS).toISOString();
  const res = await client.execute({
    sql: `SELECT id, ts, session, page, event, value, meta, user_id FROM client_metrics
          WHERE ts >= :cutoff ORDER BY id`,
    args: { cutoff },
  });

  const pages = new Map<
    string,
    { views: number; errors: number; visits: number[]; samples: Map<string, number[]> }
  >();
  // One entry per view, keyed by session + the view id metrics-client.ts stamped on every row
  // of that view. The list is ordered by `at`, the open's first row's observation time; `seq`,
  // the row id it was last seen at, breaks ties (an old client's beacon gave every row one
  // arrival `ts`). Ordering by `seq` alone listed a long-held tab by when it closed.
  const opens = new Map<string, PageOpen & { seq: number }>();
  const errors: ClientError[] = [];
  for (const row of res.rows) {
    const page = String(row.page ?? "");
    const event = String(row.event ?? "");
    const friend = row.user_id != null && String(row.user_id) !== adminUid;
    const { pv: rowPv, meta } = splitMeta(row.meta === null ? null : String(row.meta));
    const pv = friend ? null : rowPv;
    if (!friend && (event === "js-error" || event === "server-error") && meta) {
      // server-error rows (instrumentation.ts) were written and surfaced NOWHERE — the
      // digest-decoding they exist for never reached /usage (audit 2026-08-19, T2.16).
      errors.push({
        at: String(row.ts ?? ""),
        page,
        message: meta,
        kind: event === "server-error" ? "server" : "client",
      });
    }
    // Server rows carry raw request paths and no view id; letting them fall through minted
    // blank all-dashes page rows in the per-page table. server-error rows exist for the errors
    // list only; isolation rows (page "server") are the health check's (finding 70118-1).
    if (SERVER_ONLY_EVENTS.has(event)) continue;
    const value = row.value === null ? null : Number(row.value);
    const finite = value !== null && Number.isFinite(value);

    const entry =
      pages.get(page) ??
      { views: 0, errors: 0, visits: [], samples: new Map<string, number[]>() };
    pages.set(page, entry);

    // ---- the open this row belongs to ----
    if (pv) {
      const key = `${String(row.session ?? "")}|${pv}`;
      const open = opens.get(key) ?? {
        // Filled in by the view's own `pageview` row; a group that never gets one is dropped
        // below, because without it nothing says which page was opened.
        page: "",
        at: String(row.ts ?? ""),
        kind: "nav" as const,
        from: null,
        errors: 0,
        parts: {} as Record<string, number>,
        seq: 0,
      };
      opens.set(key, open);
      open.seq = Number(row.id) || open.seq;
      if (event === "pageview") open.page = page;
      // The vitals are filed only against the view the DOCUMENT loaded, so their presence is
      // what distinguishes a real load from an in-app navigation.
      else if (event === "ttfb" || event === "fcp" || event === "lcp") open.kind = "load";
      // nav-ms rides in the arriving view's group but carries the page it was clicked ON.
      if (event === "nav-ms") open.from = page;
      if (event === "js-error") open.errors += 1;
      else if (finite) open.parts[event] = value;
    }

    // ---- the page's 7-day distribution ----
    if (event === "pageview") {
      entry.views += 1;
      continue;
    }
    // Counted, not sampled — and counted before the value check, because a js-error row
    // carries its message in `meta` and may have no numeric value at all.
    if (event === "js-error") {
      entry.errors += 1;
      continue;
    }
    if (!finite) continue;
    if (event === "visit-ms") entry.visits.push(value);
    else {
      const bucket = entry.samples.get(event) ?? [];
      bucket.push(value);
      entry.samples.set(event, bucket);
    }
  }

  // Newest first, then capped per page rather than globally: ten Home opens must not push
  // Playlists off the list entirely on a day spent on Home.
  const perPage = new Map<string, number>();
  const recent: PageOpen[] = [];
  for (const open of [...opens.values()].sort(
    (a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : b.seq - a.seq),
  )) {
    if (!open.page) continue;
    const n = perPage.get(open.page) ?? 0;
    if (n >= OPENS_PER_PAGE) continue;
    perPage.set(open.page, n + 1);
    recent.push({
      page: open.page,
      at: open.at,
      kind: open.kind,
      from: open.from,
      errors: open.errors,
      parts: open.parts,
    });
  }

  const summary = [...pages.entries()]
    .map(([page, e]) => {
      const stats: Record<string, MetricStat> = {};
      for (const event of SUMMARY_EVENTS) {
        const values = e.samples.get(event);
        if (!values?.length) continue;
        stats[event] = {
          n: values.length,
          p50: percentile(values, 0.5),
          p95: percentile(values, 0.95),
        };
      }
      return {
        page,
        views: e.views,
        errors: e.errors,
        avgVisitMs: e.visits.length
          ? e.visits.reduce((n, v) => n + v, 0) / e.visits.length
          : null,
        stats,
      };
    })
    .sort((a, b) => b.views - a.views || a.page.localeCompare(b.page));

  // Newest first, a handful — enough to read what broke without the page becoming a log
  // viewer. The full history stays queryable in the table.
  return { pages: summary, opens: recent, errors: errors.reverse().slice(0, 5) };
}

// ── Store bench (/api/cron/store-bench) ─────────────────────────────────────────────────
// Round trips from wherever this code runs, for docs/STORE_MIGRATION.md's R1 (a production
// function against each store). Serial on purpose: each sample is one round trip, not a share
// of a parallel burst. A failed probe counts as a failure and adds no sample.

export type BenchProbe = { n: number; p50: number; p95: number; max: number; failures: number };
export type BenchResult = { store: "core" | "telemetry"; host: string; probes: Record<string, BenchProbe> };

async function benchProbe(n: number, run: () => Promise<unknown>): Promise<BenchProbe> {
  const ms: number[] = [];
  let failures = 0;
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    try {
      await run();
      ms.push(Math.round((performance.now() - t0) * 10) / 10);
    } catch {
      failures++;
    }
  }
  return ms.length
    ? { n, p50: percentile(ms, 0.5), p95: percentile(ms, 0.95), max: Math.max(...ms), failures }
    : { n, p50: 0, p95: 0, max: 0, failures };
}

/** The store's host for the bench report: never the token, never a path on disk. */
function storeHost(u: string): string {
  return u.startsWith("file:") ? "file" : new URL(u).host;
}

async function benchStore(u: UserDb, store: "core" | "telemetry"): Promise<BenchResult> {
  if (store === "telemetry") {
    return {
      store,
      host: storeHost(separateTelemetry ? telemetryUrl : url),
      probes: {
        // Each under the telemetry fetch's own 4 s single attempt.
        select1: await benchProbe(10, async () => (await getTelemetryClient()).execute("SELECT 1")),
      },
    };
  }
  return {
    store,
    host: storeHost(url),
    probes: {
      select1: await benchProbe(30, async () => (await u.client()).execute("SELECT 1")),
      metaRead: await benchProbe(10, () => getMeta(u, WRITE_SEQ_KEY)),
      // Null version = read fresh, never from the data cache.
      historyIndex: await benchProbe(2, () => getHistoryIndex(u, null)),
    },
  };
}

// ── forUser: the only way to a user's data (multi-user PLAN §6.2 layer 3) ──────────────────
// Every per-user function above takes the user's database as its first argument and none is
// exported: a caller gets them from forUser(uid), bound to that user's database, so a call
// that forgets the user does not compile, and nothing at module level can run against "the"
// database (static check S3 holds the module's exports to the list in
// tests/isolation/static.test.ts). Which database a uid has is its `users` row's db_name
// (PLAN §4.2), never a constant: the identity read every request makes, and the claim, call
// forUserAt with the db_name they read, and forUser(uid) resolves to the last name named in
// this process. A name that changed (a restore moved the user) is rebuilt before use: the old
// client and the old open verdict are dropped, so the next statement opens the new database
// and checks its owner. A uid nothing has named in this process throws.
const USER_FNS = {
  acquireLock,
  benchStore,
  checkPlayedAtConvention,
  claimLibraryScan,
  clearSpotifyTokens,
  findTrackWithPlaylists,
  getAllTimePlays,
  getAllTimeStats,
  getHealthMarks,
  getCleanBackupPref,
  getContextName,
  getContextsFullCheckAt,
  getCurrentHomePayload,
  getDailyStats,
  getHistoryIndex,
  getHistoryIndexVersion,
  getHistoryManifest,
  getHistorySegment,
  getHomePayload,
  getLastSync,
  getLibraryIndex,
  getLibraryIndexVersion,
  getLibrarySyncedAt,
  getFriendScanAt,
  getFriendVisiblePlaylists,
  getFriendVisiblePlaylistTracks,
  getFriendVisibleTracks,
  getUnvouchedStamp,
  vouchPlaylistTracks,
  getLibraryTracks,
  getLikedFill,
  getLikedSignals,
  getMeId,
  getPlaylistHeader,
  getPlaylistSnapshot,
  getPlaylistSnapshots,
  getPlaylistTrackOrder,
  getPlaylistTracks,
  getPlaysByDay,
  getSavedSyncedAt,
  getSpotifyTokens,
  getStoredPlaylist,
  getStoredPlaylists,
  getUniqueSongCount,
  getQueueStrays,
  getUserTz,
  getUserTzOffset,
  hasPlaysBeforeDay,
  hasHomePayload,
  homePayloadCurrent,
  ledgerSyncCall,
  markHomePayloadStale,
  maybeRecomputeAllTimeStats,
  playedTracksInContext,
  readHistorySegment,
  readProbe,
  readSavedRows,
  rebuildHomePayload,
  recomputeAllTimeStats,
  recomputeUniqueSongCount,
  recordContexts,
  recordPlays,
  refreshAfterDurationArrivals,
  releaseLibraryScan,
  releaseLock,
  renewLibraryScan,
  removeCachedPlaylistTrack,
  searchHistory,
  setContextsFullCheckAt,
  setHealthMark,
  setLibrarySyncedAt,
  setLibraryListedAt,
  setQueueStrays,
  setSpotifyTokens,
  setUserTz,
  setUserTzOffset,
  storePlaylistHeader,
  storePlaylists,
  storePlaylistTracks,
  storeLikedFillPage,
  storeSavedDiff,
  storeSavedTracks,
  unresolvedContextUris,
  unseenContexts,
  upsertStoredPlaylist,
  writeProbe,
};

type Bound<F> = F extends (u: UserDb, ...args: infer A) => infer R ? (...args: A) => R : never;
export type UserStore = {
  readonly uid: Uid;
  readonly dbName: string;
  /** The database's `store_epoch` (PLAN §4.5): part of every cache key and search ETag. */
  storeEpoch(): Promise<string>;
} & { readonly [K in keyof typeof USER_FNS]: Bound<(typeof USER_FNS)[K]> };

/** A user's data, bound to the database their `users` row names, as this request's identity
 *  read (or the claim) read it. Throws for a uid nothing has named in this process. */
export function forUser(uid: Uid): UserStore {
  const dbName = userDbNames().get(uid);
  if (!dbName) throw new Error(`no database is named for user ${uid}: the identity read or the claim names it`);
  return forUserAt(uid, dbName);
}

/** The same, at a named database: what the identity read and the claim call with the user's
 *  db_name, and what the tests use for their per-user files. It records the name for forUser,
 *  rebuilding the entry when the name changed. The open's owner check is what stands between a
 *  wrong name and someone else's data. */
export function forUserAt(uid: Uid, dbName: string): UserStore {
  const names = userDbNames();
  const was = names.get(uid);
  if (was !== dbName) {
    if (was !== undefined) {
      openedDbs().delete(openKey(uid, was));
      userClients().delete(was);
    }
    names.set(uid, dbName);
  }
  const u = userDb(uid, dbName);
  const store: Record<string, unknown> = { uid, dbName, storeEpoch: () => u.epoch() };
  for (const [name, fn] of Object.entries(USER_FNS)) {
    store[name] = (...args: unknown[]) => (fn as (u: UserDb, ...a: unknown[]) => unknown)(u, ...args);
  }
  return Object.freeze(store) as unknown as UserStore;
}
