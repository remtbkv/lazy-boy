// The app database's schema as versioned steps (docs/multi-user/PLAN.md §4.2, §4.5).
//
// `lazyboy-app` holds identity, ciphertext and scheduling and no listening data. This file
// is data only and imports nothing, so `scripts/phase2-app-db.mjs` can import it by path under
// plain Node; src/lib/app-db.ts holds every statement the runtime runs on the database.
//
// A step is additive (old code still reads the database: `min_reader` stays) or a rebuild
// (`min_reader` rises to the step's version, so an older build refuses the database instead of
// misreading it). `schema_version` and `min_reader` live in `app_meta`.

export type SchemaStep = { version: number; kind: "additive" | "rebuild"; statements: string[] };

// Statuses as PLAN.md §4.2 lists them, minus `dormant`: RULINGS Oct 15 12:26 PM keeps friends'
// history while they stay connected, with no idle pause.
export const USER_STATUSES = [
  "provisioning",
  "invited",
  "active",
  "needs_reconnect",
  "removed",
  "revoked",
  "disabled",
  "deleting",
  "deleted",
] as const;
export type UserStatus = (typeof USER_STATUSES)[number];

export const APP_SCHEMA: readonly SchemaStep[] = [
  {
    version: 1,
    kind: "additive",
    statements: [
      `CREATE TABLE IF NOT EXISTS users (
        uid               TEXT PRIMARY KEY,
        account_id        TEXT UNIQUE,
        spotify_id        TEXT NOT NULL,
        db_name           TEXT NOT NULL UNIQUE,
        status            TEXT NOT NULL,
        status_at         INTEGER NOT NULL,
        is_admin          INTEGER NOT NULL DEFAULT 0,
        session_epoch     INTEGER NOT NULL DEFAULT 0,
        terms_version     TEXT,
        terms_accepted_at INTEGER,
        invited_at        INTEGER NOT NULL,
        claimed_at        INTEGER,
        last_sign_in      INTEGER
      )`,
      // One open invite per Spotify id, so a claim can never match two rows.
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_open_invite ON users (spotify_id) WHERE status = 'invited'`,
      `CREATE TABLE IF NOT EXISTS user_tokens (
        uid        TEXT PRIMARY KEY,
        blob       TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        granted_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS sync_state (
        uid             TEXT PRIMARY KEY,
        state           TEXT NOT NULL,
        next_probe_at   INTEGER NOT NULL,
        next_rescan_at  INTEGER,
        lease_owner     TEXT,
        lease_until     INTEGER,
        failures        INTEGER NOT NULL DEFAULT 0,
        last_error      TEXT,
        last_ok_at      INTEGER,
        last_harvest_at INTEGER,
        quota_day       TEXT,
        rp_calls        INTEGER NOT NULL DEFAULT 0,
        lag_p50_s       INTEGER,
        lag_p95_s       INTEGER
      )`,
      `CREATE TABLE IF NOT EXISTS events (
        id      INTEGER PRIMARY KEY,
        at      INTEGER NOT NULL,
        uid     TEXT,
        code    TEXT NOT NULL,
        alarmed INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT)`,
    ],
  },
  {
    // Phase 4a: sign-up is a request form (RULINGS Oct 15 12:46 PM). A request holds what the form
    // took (the e-mail on the person's Spotify account, a name or a filler, the terms version they
    // accepted, when); `invite.mjs --approve` links it to the `invited` users row it provisions
    // (`uid`) and to the join link's token by its hash (`join_hash`); the claim marks it
    // `claimed`. Statuses: pending | approved | claimed. A declined or expired request is deleted,
    // and so is a claimed one with its account (§12.3 step 1), since it holds the e-mail.
    version: 2,
    kind: "additive",
    statements: [
      `CREATE TABLE IF NOT EXISTS requests (
        id            TEXT PRIMARY KEY,
        email         TEXT NOT NULL,
        name          TEXT NOT NULL,
        status        TEXT NOT NULL,
        created_at    INTEGER NOT NULL,
        status_at     INTEGER NOT NULL,
        terms_version TEXT NOT NULL,
        uid           TEXT UNIQUE,
        join_hash     TEXT UNIQUE
      )`,
      // One open request per address, so a resubmission cannot hand out a second cookie for it.
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_requests_open_email ON requests (email) WHERE status IN ('pending', 'approved')`,
      `CREATE INDEX IF NOT EXISTS idx_requests_created ON requests (created_at)`,
    ],
  },
  {
    // When the user's own tab last pinged /api/sync (load, return or its 2-minute timer while
    // visible). A track change is harvested at once only while the tab was seen in the last 5
    // minutes; otherwise it waits for a 20-minute batch (harvest-policy.ts UNWATCHED_BATCH_MS,
    // lane 71805, audit 71804 F1).
    version: 3,
    kind: "additive",
    statements: [`ALTER TABLE sync_state ADD COLUMN tab_at INTEGER`],
  },
  {
    // Lane 71738 row 7: the owner alarm and the grant reads ask `events` by code and time on every
    // tick (app-db.ts readOwnerAlarm, readGrantCase); without this they scan the whole table.
    // Step 4 since lane 71758: 71805's tab_at landed as step 3 first.
    version: 4,
    kind: "additive",
    statements: [`CREATE INDEX IF NOT EXISTS idx_events_code_at ON events (code, at)`],
  },
  {
    // The form's per-client limit (71724 F2): the keyed hash of the network a request came from
    // (src/lib/join-client.ts), so a client holds at most one pending request. NULL on rows from
    // before this step, on a request with no usable address, and once `invite.mjs --approve` has
    // approved it. Additive: older code names its columns and never reads this one.
    // Step 5 since lane 71758: 71805's tab_at (3) and 71738's index (4) landed first.
    version: 5,
    kind: "additive",
    statements: [`ALTER TABLE requests ADD COLUMN client_key TEXT`],
  },
  {
    // Friends (docs/FRIENDS.md §3): a code's keyed hash with its maker's chosen name; one row per
    // pair, uids ordered, pending until the one who did not ask accepts; Do not disturb; the songs
    // one friend queued for another, held until the receiver's step delivers them; each user's count of friend reads today. No user has a row
    // until they act, so every existing user starts unlinked. Additive: older code never names them.
    version: 6,
    kind: "additive",
    statements: [
      `CREATE TABLE IF NOT EXISTS friend_codes (
        code_hash  TEXT PRIMARY KEY,
        uid        TEXT NOT NULL UNIQUE,
        name       TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS friend_links (
        lo_uid     TEXT NOT NULL,
        hi_uid     TEXT NOT NULL,
        state      TEXT NOT NULL,
        asker      TEXT NOT NULL,
        lo_name    TEXT NOT NULL,
        hi_name    TEXT NOT NULL,
        check_no   TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        state_at   INTEGER NOT NULL,
        lo_read_at INTEGER,
        hi_read_at INTEGER,
        accept_tries INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (lo_uid, hi_uid),
        CHECK (lo_uid < hi_uid),
        CHECK (asker IN (lo_uid, hi_uid)),
        CHECK (state IN ('pending', 'linked'))
      )`,
      `CREATE INDEX IF NOT EXISTS idx_friend_links_hi ON friend_links (hi_uid)`,
      `CREATE TABLE IF NOT EXISTS friend_prefs (uid TEXT PRIMARY KEY, dnd INTEGER NOT NULL DEFAULT 0)`,
      `CREATE TABLE IF NOT EXISTS friend_queue (
        id         TEXT PRIMARY KEY,
        from_uid   TEXT NOT NULL,
        to_uid     TEXT NOT NULL,
        uri        TEXT NOT NULL,
        title      TEXT NOT NULL,
        artist     TEXT NOT NULL,
        status     TEXT NOT NULL,
        reason     TEXT,
        attempts   INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        status_at  INTEGER NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_friend_queue_to ON friend_queue (to_uid, status)`,
      `CREATE INDEX IF NOT EXISTS idx_friend_queue_from ON friend_queue (from_uid, created_at)`,
      // How many times friends read this user's database on one UTC day (the cap in FRIENDS.md §4).
      `CREATE TABLE IF NOT EXISTS friend_reads (uid TEXT PRIMARY KEY, day TEXT NOT NULL, n INTEGER NOT NULL)`,
    ],
  },
  {
    // When a friend's read last found this user's library scan too old to serve (FRIENDS.md §4, lane
    // 72716): for FRIEND_STALE_RECHECK_MS after it, friends' reads are refused without opening the
    // user's database, so a stale refusal is bounded and spends none of the 40 a day. NULL until a
    // stale verdict. Additive: older code names friend_reads' other columns only.
    version: 7,
    kind: "additive",
    statements: [`ALTER TABLE friend_reads ADD COLUMN stale_at INTEGER`],
  },
  {
    // When a held song's 7 days count from (FRIENDS.md §6, lane 72730): NULL is created_at. Each
    // resume of delivery after a pause moves it on by the paused time the song lived through, so the
    // 7 days count only time delivery ran (app-db stampFriendsLinking, friendSweeps). Additive: older
    // code names friend_queue's other columns only.
    version: 8,
    kind: "additive",
    statements: [`ALTER TABLE friend_queue ADD COLUMN clock_at INTEGER`],
  },
];

export const APP_SCHEMA_VERSION = APP_SCHEMA[APP_SCHEMA.length - 1].version;

/** The statements that bring a database from `fromVersion` (0 = empty) to the code's version,
 *  one list per step, each to run as one write batch. The version keys ride in each step's
 *  batch, so a crash between steps leaves a database at a version it really has. */
export function appSchemaBatches(fromVersion: number, minReader: number): string[][] {
  let reader = minReader;
  return APP_SCHEMA.filter((s) => s.version > fromVersion).map((s) => {
    if (s.kind === "rebuild" || reader === 0) reader = s.version;
    return [
      ...s.statements,
      `INSERT INTO app_meta (key, value) VALUES ('schema_version', '${s.version}')
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      `INSERT INTO app_meta (key, value) VALUES ('min_reader', '${reader}')
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ];
  });
}

/** The admin's `users` row (PLAN.md §11.4 step 1): `account_id` NULL until his next sign-in
 *  binds it, `db_name` 'lazyboy', active, admin, epoch 0, the same uid and epoch Phase 1's
 *  cookies carry, so he stays signed in. Inserts nothing if a row with that uid exists. */
export function adminRowStatement(uid: string, spotifyId: string, now: number) {
  return {
    sql: `INSERT INTO users (uid, account_id, spotify_id, db_name, status, status_at, is_admin,
                             session_epoch, invited_at)
          VALUES (:uid, NULL, :sid, 'lazyboy', 'active', :now, 1, 0, :now)
          ON CONFLICT(uid) DO NOTHING`,
    args: { uid, sid: spotifyId, now },
  };
}
