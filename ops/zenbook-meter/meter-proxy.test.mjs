// The meter's core fence (docs/STORE_MIGRATION.md §6.8). While FENCE_FILE exists, any hrana
// request carrying a statement that names a core table gets a 503 and never reaches sqld;
// telemetry statements pass. Run: node --test ops/zenbook-meter/meter-proxy.test.mjs
// (npm test runs it). Nothing here touches the Zenbook: the proxy runs on a loopback port in
// front of a stub upstream, with its fence file and log dir in a temp dir.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { coreStatement, namesCoreTable } from "./meter-proxy.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const DB_TS = path.join(here, "..", "..", "src", "lib", "db.ts");

const CORE = ["tracks", "plays", "contexts", "meta", "playlists", "playlist_tracks", "saved_tracks"];
const TELEMETRY = ["api_log", "client_metrics", "usage_ledger", "cpu_meter", "budget_days", "budget_db_days"];

/** Every SQL statement in db.ts: each string or template literal that starts with a SQL verb,
 *  `${…}` interpolations replaced by a bare `x`, multi-statement strings (the schemas) split
 *  on `;`. */
function dbTsStatements() {
  const src = fs.readFileSync(DB_TS, "utf8");
  const out = [];
  // SQL fragments db.ts keeps in constants (`const F = \`...\`` or `const f = (a) => \`...\``, and
  // `const G = f(...)`), so a statement built from one (lane 72751's FRIEND_VISIBLE) is judged by
  // the tables its fragment names, not lost to the interpolation.
  const frag = new Map();
  for (const m of src.matchAll(/const (\w+) = (?:\([^)]*\) => )?`([^`]*)`/g)) frag.set(m[1], m[2]);
  for (const m of src.matchAll(/const (\w+) = (\w+)\(/g)) if (frag.has(m[2]) && !frag.has(m[1])) frag.set(m[1], frag.get(m[2]));
  const lit = /`((?:[^`\\]|\\.)*)`|"((?:[^"\\\n]|\\.)*)"/g;
  for (const m of src.matchAll(lit)) {
    const body = (m[1] ?? m[2]).replace(/\$\{\s*(\w+)\s*\}/g, (all, name) => frag.get(name) ?? all).replace(/\$\{[^}]*\}/g, "x");
    for (const part of body.split(";")) {
      const s = part.replace(/--[^\n]*/g, "").replace(/\s+/g, " ").trim();
      if (/^(SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|PRAGMA|WITH|REPLACE)\b/i.test(s)) out.push(s);
    }
  }
  return out;
}

const word = (names, s) => names.some((t) => new RegExp(`\\b${t}\\b`, "i").test(s));

test("db.ts: every core statement is fenced, every telemetry statement passes", () => {
  const stmts = dbTsStatements();
  assert.ok(stmts.length > 80, `extracted only ${stmts.length} statements`);
  let core = 0;
  let tel = 0;
  const neither = [];
  for (const s of stmts) {
    // The oracle, independent of the classifier: a statement that mentions a telemetry table
    // is telemetry (client_metrics has a `meta` COLUMN); otherwise one that mentions a core
    // table anywhere is core.
    if (word(TELEMETRY, s)) {
      tel++;
      assert.equal(namesCoreTable(s), null, `telemetry statement fenced: ${s}`);
    } else if (word(CORE, s)) {
      core++;
      assert.notEqual(namesCoreTable(s), null, `core statement passed: ${s}`);
    } else {
      neither.push(s);
    }
  }
  assert.ok(core > 60, `core ${core}`);
  assert.ok(tel >= 18, `telemetry ${tel}`);
  // What names no table at all: the bench's probe. Anything else here means the extraction
  // lost a table name to an interpolation and the oracle could not judge it.
  assert.deepEqual([...new Set(neither)], ["SELECT 1"]);
});

test("classifier known answers", () => {
  const fenced = [
    "SELECT value FROM meta WHERE key = ?",
    "select * from Plays",
    'INSERT OR IGNORE INTO "plays" (track_id) VALUES (?)',
    "UPDATE plays SET skipped = 0",
    "DELETE FROM playlist_tracks WHERE playlist_id = ?",
    "SELECT 1 FROM tracks t JOIN plays p ON p.track_id = t.id",
    "CREATE INDEX IF NOT EXISTS idx_plays_track ON plays (track_id)",
    "CREATE TABLE IF NOT EXISTS saved_tracks (track_id TEXT)",
    "ALTER TABLE contexts ADD COLUMN checked_at TEXT",
    "PRAGMA table_info(tracks)",
    "PRAGMA table_info( 'playlists' )",
    "SELECT * FROM main.meta",
  ];
  for (const s of fenced) assert.ok(namesCoreTable(s), `should fence: ${s}`);
  const passed = [
    "SELECT 1",
    "INSERT INTO client_metrics (ts, session, page, event, value, meta) VALUES (?, ?, ?, ?, ?, ?)",
    "SELECT id, ts, session, page, event, value, meta FROM client_metrics WHERE ts >= ?",
    "INSERT INTO usage_ledger (day, reader) VALUES (?, ?) ON CONFLICT(day, reader) DO UPDATE SET calls = calls + 1",
    "PRAGMA table_info(api_log)",
    "CREATE INDEX IF NOT EXISTS idx_api_log_ts ON api_log (ts)",
    "SELECT * FROM metadata",
    "SELECT * FROM tracks_archive",
  ];
  for (const s of passed) assert.equal(namesCoreTable(s), null, `should pass: ${s}`);
});

// Hand-written SQL through 8090 (a script, a console session), in forms db.ts never uses
// (finding 70167-2).
test("classifier: a quoted schema, a comma join, UPDATE OR, a parenthesized or unspaced name, comment markers in strings", () => {
  const fenced = [
    'DELETE FROM "main"."plays"',
    "DELETE FROM [main].[plays]",
    "DELETE FROM `main`.`plays`",
    "SELECT count(*) FROM api_log, plays",
    "SELECT a.ts FROM api_log AS a, main.plays p WHERE p.track_id = a.path",
    "UPDATE OR IGNORE plays SET skipped = 1",
    "UPDATE OR REPLACE meta SET value = 'x' WHERE key = 'spotify_tokens'",
    "SELECT * FROM (plays)",
    'SELECT * FROM"plays"',
    "SELECT '--' AS a, track_id FROM plays",
    "SELECT '/*' FROM api_log; DELETE FROM plays; SELECT '*/' FROM api_log",
  ];
  for (const s of fenced) assert.ok(namesCoreTable(s), `should fence: ${s}`);
  // A core name inside a string value is data, not a table.
  assert.equal(namesCoreTable("INSERT INTO api_log (note) VALUES ('rows from plays')"), null);
});

// What the 70167-2 widening must leave alone: a comma outside a FROM list, a core word as a
// string value or a column, a single-quoted table name, comments that are comments.
test("classifier controls: column lists, string values and comments", () => {
  const fenced = [
    "DELETE FROM 'plays'",
    "DELETE FROM /* x */ plays",
    "DELETE FROM -- x\n plays",
  ];
  for (const s of fenced) assert.ok(namesCoreTable(s), `should fence: ${s}`);
  const passed = [
    "SELECT ts, meta FROM client_metrics",
    "SELECT ts, session, meta FROM client_metrics, api_log WHERE meta IS NOT NULL",
    "SELECT meta FROM client_metrics ORDER BY ts, meta",
    "INSERT INTO api_log (path) VALUES ('/plays')",
    "INSERT INTO api_log (path, note) VALUES ('x', 'plays')",
    "SELECT * FROM api_log -- FROM plays",
    "SELECT * FROM api_log /* DELETE FROM plays */",
  ];
  for (const s of passed) assert.equal(namesCoreTable(s), null, `should pass: ${s}`);
});

// Lane 71343's counterexamples, each null before lane 71344's change; SQLite 3.53.4 runs every one.
test("classifier: a list comma after a parenthesis, a quote or ( right after FROM, JOIN, ON or EXISTS, table_info (", () => {
  const fenced = [
    // 71343-1: a comma in a FROM list or after a join's ON (meter-proxy.mjs:21), after a (…) group
    ["SELECT * FROM (api_log), plays", "plays"],
    ["SELECT * FROM api_log, (SELECT 1) s, plays", "plays"],
    ["SELECT * FROM api_log, json_each('[1]') j, plays", "plays"],
    ["SELECT * FROM api_log a JOIN client_metrics c ON (a.ts = c.ts), plays", "plays"],
    ["SELECT * FROM api_log a JOIN client_metrics c ON coalesce(a.ts, c.ts) = 1, plays", "plays"],
    ["SELECT * FROM api_log a JOIN client_metrics c ON a.ts IN (1, 2), plays", "plays"],
    // 71343-2: "A quote or `(` may follow the keyword with no space" (meter-proxy.mjs:45-46)
    ['SELECT * FROM"api_log", plays', "plays"],
    ["SELECT * FROM[api_log], plays", "plays"],
    ['SELECT * FROM api_log JOIN"client_metrics", plays', "plays"],
    ['SELECT * FROM api_log a JOIN client_metrics c ON"c".ts = a.ts, plays', "plays"],
    ["SELECT * FROM(api_log), plays", "plays"],
    ["SELECT * FROM api_log a JOIN client_metrics c ON(a.ts = c.ts), plays", "plays"],
    // 71343-3: `IF [NOT] EXISTS` then a quote (meter-proxy.mjs:41-42)
    ['DROP TABLE IF EXISTS"plays"', "plays"],
    ["DROP TABLE IF EXISTS[meta]", "meta"],
    ['CREATE TABLE IF NOT EXISTS"plays" (id INTEGER)', "plays"],
    // 71343-4: whitespace or a comment before table_info's parenthesis (comments stripped, :23)
    ["PRAGMA table_info (plays)", "plays"],
    ["PRAGMA table_info/**/(plays)", "plays"],
  ];
  for (const [s, t] of fenced) assert.equal(namesCoreTable(s)?.toLowerCase(), t, `should fence: ${s}`);
  // Controls: 70690's comma inside a function call after ON, and the spaced forms.
  assert.equal(namesCoreTable("SELECT * FROM api_log a JOIN client_metrics c ON coalesce(c.ts, meta) = 1"), null);
  assert.equal(namesCoreTable("SELECT * FROM api_log a JOIN client_metrics c ON c.meta = a.path"), null);
  for (const s of ["DROP TABLE IF EXISTS plays", "PRAGMA table_info(plays)", 'CREATE INDEX IF NOT EXISTS"i" ON plays (track_id)']) {
    assert.equal(namesCoreTable(s), "plays", `should fence: ${s}`);
  }
});

// 71343-5: a bare `meta` or a single-quoted bare word right after ON or DISTINCT FROM reads as a
// table (meter-proxy.mjs:47-49), fail-closed; written `c.meta` it passes. SQLite runs all three.
test("classifier: a bare meta or 'plays' right after ON or DISTINCT FROM is fenced, c.meta passes", () => {
  const fenced = [
    ["SELECT * FROM api_log a JOIN client_metrics c ON meta = a.path", "meta"], // 71343-5
    ["SELECT * FROM client_metrics WHERE ts IS DISTINCT FROM meta", "meta"], // 71343-5
    ["SELECT * FROM api_log a JOIN client_metrics c ON 'plays' = c.page", "plays"], // 71343-5
  ];
  for (const [s, t] of fenced) assert.equal(namesCoreTable(s), t, `should fence: ${s}`);
  assert.equal(namesCoreTable("SELECT * FROM client_metrics c WHERE ts IS DISTINCT FROM c.meta"), null);
});

// 71343-6: forms meter-proxy.mjs:41-42 promises (`UPDATE OR <conflict>`, `IF [NOT] EXISTS`, a
// `main.` schema) that no other test pinned; each row fails on the one-line mutant named beside it.
test("classifier: UPDATE OR FAIL, ROLLBACK and ABORT, IF EXISTS without NOT, whitespace round the schema's dot", () => {
  const fenced = [
    ["UPDATE OR FAIL plays SET skipped = 1", "plays"], // :58 `|FAIL|` dropped
    ["UPDATE OR ROLLBACK plays SET skipped = 1", "plays"], // :58 `ROLLBACK|ABORT|` dropped
    ["UPDATE OR ABORT meta SET value = ? WHERE key = ?", "meta"], // :58 `ROLLBACK|ABORT|` dropped
    ["DROP TABLE IF EXISTS plays", "plays"], // :59 `(?:NOT\s+)?EXISTS` made `NOT\s+EXISTS`
    ["DELETE FROM main . plays", "plays"], // :61 `\s*\.\s*` made `\.`
    ['SELECT * FROM "main"\n."plays"', "plays"], // :61 `\s*\.\s*` made `\.`
  ];
  for (const [s, t] of fenced) assert.equal(namesCoreTable(s), t, `should fence: ${s}`);
});

// ops/zenbook-meter's comments against the files they describe (finding 70167-7).
test("comments: the readmeter service names the timer's interval, the header names every telemetry table", () => {
  const svc = fs.readFileSync(path.join(here, "lazyboy-readmeter.service"), "utf8");
  assert.doesNotMatch(svc, /hourly/i, "the service's Description says hourly");
  assert.match(svc, /every 15 minutes/);
  const head = fs.readFileSync(path.join(here, "meter-proxy.mjs"), "utf8").split("import http")[0];
  assert.deepEqual(TELEMETRY.filter((t) => !head.includes(t)), [], "meter-proxy.mjs header's telemetry list");
});

test("comments control: the readmeter timer fires every 15 minutes", () => {
  const timer = fs.readFileSync(path.join(here, "lazyboy-readmeter.timer"), "utf8");
  assert.match(timer, /^OnCalendar=\*:0\/15$/m);
});

test("request shapes: execute, batch with stored SQL, sequence, cursor", () => {
  const tel = "INSERT INTO api_log (ts) VALUES (?)";
  const core = "SELECT value FROM meta WHERE key = ?";
  const pipeline = (...requests) => ({ baton: null, requests });
  assert.equal(coreStatement(pipeline({ type: "execute", stmt: { sql: tel } }, { type: "close" })), null);
  assert.equal(coreStatement(pipeline({ type: "execute", stmt: { sql: core } })), core);
  // libsql's batch: the SQL is stored once and referenced by id.
  const stored = pipeline(
    { type: "store_sql", sql_id: 1, sql: tel },
    { type: "store_sql", sql_id: 2, sql: core },
    { type: "batch", batch: { steps: [{ stmt: { sql_id: 1 } }, { stmt: { sql_id: 2 } }] } },
    { type: "close" },
  );
  assert.equal(coreStatement(stored), core);
  const telOnly = pipeline(
    { type: "store_sql", sql_id: 1, sql: tel },
    { type: "batch", batch: { steps: [{ stmt: { sql_id: 1 } }, { stmt: { sql_id: 1 } }] } },
  );
  assert.equal(coreStatement(telOnly), null);
  // executeMultiple: the schema init of an old deployment.
  assert.ok(coreStatement(pipeline({ type: "sequence", sql: "CREATE TABLE IF NOT EXISTS tracks (id TEXT);" })));
  assert.equal(coreStatement(pipeline({ type: "sequence", sql: "CREATE TABLE IF NOT EXISTS api_log (id INTEGER);" })), null);
  assert.ok(coreStatement({ baton: null, batch: { steps: [{ stmt: { sql: core } }] } }));
  // A stored id this request never defined can't be read: fail closed.
  assert.ok(coreStatement(pipeline({ type: "execute", stmt: { sql_id: 9 } })));
  assert.equal(coreStatement(null), null);
});

// ── The running proxy ───────────────────────────────────────────────────────────────────

const emptyPipeline = (req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ baton: null, base_url: null, results: [] }));
};

async function withProxy(fn, answer = emptyPipeline) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meter-fence-"));
  const fenceFile = path.join(dir, "FENCE_CORE");
  const logDir = path.join(dir, "log");
  const upstreamHits = [];
  const upstream = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      upstreamHits.push(body);
      answer(req, res);
    });
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const child = spawn(process.execPath, [path.join(here, "meter-proxy.mjs")], {
    env: {
      ...process.env,
      LISTEN: "127.0.0.1:0",
      UPSTREAM: `127.0.0.1:${upstream.address().port}`,
      LOG_DIR: logDir,
      FENCE_FILE: fenceFile,
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const port = await new Promise((resolve, reject) => {
    let out = "";
    child.stdout.on("data", (c) => {
      out += c;
      const m = out.match(/meter-proxy 127\.0\.0\.1:(\d+)/);
      if (m) resolve(Number(m[1]));
    });
    child.on("exit", (code) => reject(new Error(`proxy exited ${code}`)));
  });
  const post = (sql) =>
    fetch(`http://127.0.0.1:${port}/v2/pipeline`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ baton: null, requests: [{ type: "execute", stmt: { sql } }, { type: "close" }] }),
    });
  /** Every query-log line once `count` are there, or whatever is there after `ms`. */
  const logLines = async (count, ms = 2000) => {
    const t0 = Date.now();
    for (;;) {
      const files = fs.existsSync(logDir) ? fs.readdirSync(logDir) : [];
      const lines = files.flatMap((f) =>
        fs.readFileSync(path.join(logDir, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)),
      );
      if (lines.length >= count || Date.now() - t0 > ms) return lines;
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  try {
    await fn({ post, fenceFile, upstreamHits, logLines });
  } finally {
    // Wait for the proxy to exit: its query-log append (logLine) runs after the response and can
    // recreate a file in logDir while rmSync walks it (ENOTEMPTY under load, 70410).
    const exited = child.exitCode === null && child.signalCode === null ? new Promise((r) => child.once("exit", r)) : null;
    child.kill();
    await exited;
    upstream.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("proxy: fence off by default, 503 for core while the file exists, telemetry always passes", async () => {
  await withProxy(async ({ post, fenceFile, upstreamHits }) => {
    const core = "SELECT value FROM meta WHERE key = 'write_seq'";
    const tel = "INSERT INTO api_log (ts) VALUES (1)";

    assert.equal((await post(core)).status, 200);
    assert.equal(upstreamHits.length, 1);

    fs.writeFileSync(fenceFile, "");
    const fenced = await post(core);
    assert.equal(fenced.status, 503);
    assert.match(await fenced.text(), /fence/i);
    assert.equal(upstreamHits.length, 1, "a fenced request must not reach sqld");
    assert.equal((await post(tel)).status, 200);
    assert.equal(upstreamHits.length, 2);

    fs.rmSync(fenceFile);
    assert.equal((await post(core)).status, 200);
    assert.equal(upstreamHits.length, 3);
  });
});

const counted = JSON.stringify({
  baton: null,
  results: [{ type: "ok", response: { type: "execute", result: { rows_read: 3, rows_written: 0 } } }],
});

// sqld ran the statement but its reply was cut (a sqld restart, the 3 AM reboot): the request
// still leaves its one line, as a meter error (finding 70167-4).
test("proxy: an upstream response that breaks mid-body leaves one query-log line with a meterError", async () => {
  await withProxy(
    async ({ post, logLines }) => {
      try {
        await (await post("SELECT * FROM api_log")).arrayBuffer();
      } catch {
        // the client sees the broken body
      }
      const lines = await logLines(1);
      assert.equal(lines.length, 1, `log after a broken upstream body: ${JSON.stringify(lines)}`);
      assert.equal(lines[0].status, 200);
      assert.ok(lines[0].meterError, "a cut response counts as a meter error");
      assert.equal(lines[0].stmts, undefined);
      await new Promise((r) => setTimeout(r, 200));
      assert.equal((await logLines(2, 0)).length, 1, "one line per request");
    },
    (req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write(counted.slice(0, 20));
      setTimeout(() => res.socket.destroy(), 50);
    },
  );
});

test("proxy control: a complete response leaves exactly one line, with its counters and no meterError", async () => {
  await withProxy(
    async ({ post, logLines }) => {
      assert.equal((await (await post("SELECT * FROM api_log")).json()).results.length, 1);
      const lines = await logLines(1);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].meterError, undefined);
      assert.equal(lines[0].stmts[0].rr, 3);
      await new Promise((r) => setTimeout(r, 200));
      assert.equal((await logLines(2, 0)).length, 1, "one line per request");
    },
    (req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(counted);
    },
  );
});
