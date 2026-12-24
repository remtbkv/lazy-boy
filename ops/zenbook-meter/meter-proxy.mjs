// lazyboy store meter: a pass-through proxy in front of sqld that logs, per request, the
// rows_read / rows_written / query_duration_ms sqld itself reports for every statement.
// These are libSQL's own counters — the exact numbers Turso bills on — so the read budget
// becomes a sum over this log instead of a model.
//
// Bytes are piped through untouched as they arrive; the meter only parses a COPY after the
// response ends, and any parse failure is logged and swallowed. A meter bug must never cost
// a query.
//
//   LISTEN (default 127.0.0.1:8090)  <- funnel + local scripts
//   UPSTREAM (default 127.0.0.1:8092) -> sqld
//   LOG_DIR  (default ~/lazyboy-sqld/querylog), one JSONL file per UTC day
//   FENCE_FILE (default ~/lazyboy-sqld/FENCE_CORE), the core fence's switch (below)
//
// THE CORE FENCE (docs/STORE_MIGRATION.md §6.8). Once production's core data lives on Turso,
// this sqld keeps only the telemetry tables (api_log, client_metrics, usage_ledger, cpu_meter,
// budget_days, budget_db_days) plus a frozen copy of the old core tables. Anything still writing core rows
// here — an old deployment a pinned tab talks to, a dev server on an old .env.local, a
// forgotten script — would put plays, or a rotated Spotify token, where nobody reads them. So
// while FENCE_FILE exists, a request carrying any statement that names a core table (after
// FROM, JOIN, INTO, UPDATE, TABLE, ON, a comma in a FROM list or after a join's ON or USING,
// or `table_info(`, stored SQL
// resolved, comments and string values stripped) is answered 503 and never reaches
// sqld; it fails loudly instead. Off when the file is absent. `touch` it on, `rm` it off: the
// check is a stat per request, no restart. meter-proxy.test.mjs pins the classifier on every
// SQL statement in src/lib/db.ts.
import http from "node:http";
import zlib from "node:zlib";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const [LHOST, LPORT] = (process.env.LISTEN ?? "127.0.0.1:8090").split(":");
const [UHOST, UPORT] = (process.env.UPSTREAM ?? "127.0.0.1:8092").split(":");
const LOG_DIR = process.env.LOG_DIR ?? path.join(os.homedir(), "lazyboy-sqld", "querylog");
const FENCE_FILE = process.env.FENCE_FILE ?? path.join(os.homedir(), "lazyboy-sqld", "FENCE_CORE");

const CORE_TABLES = ["tracks", "plays", "contexts", "meta", "playlists", "playlist_tracks", "saved_tracks"];
// A core table right after one of the fence's keywords (optionally `UPDATE OR <conflict>`,
// `IF [NOT] EXISTS`, opening parentheses, a `main.` schema, quoted or not, and a quote), after
// a comma in a FROM or JOIN list (`FROM api_log, plays`) or after a join's ON or USING (…)
// constraint (`JOIN c ON 1 = 1, plays`), or inside `table_info(`. A column constraint's or an
// upsert's ON (`ON CONFLICT`, `ON DELETE`, `ON UPDATE`) starts no list. A quote or
// `(` may follow the keyword with no space. `\b` after the name keeps `metadata` and
// `tracks_archive` out; client_metrics' `meta` COLUMN written `c.meta` never matches, but a bare
// `meta` or a single-quoted bare word (`'plays'`) right after ON or `DISTINCT FROM` reads as a
// table and is fenced (fail-closed, finding 71343-5), so write `c.meta` there. The list scan
// steps over one level of `(…)` without reading the commas inside it (`FROM (api_log), plays`
// is fenced, `ON coalesce(c.ts, meta) = 1` is not; a deeper nesting before the comma still
// ends the scan, finding 71343-1), and stops at the next clause keyword, `;` or any other
// parenthesis, so a column list's commas
// (`ORDER BY ts, meta`) are not a FROM list's, and each scan ends at the next FROM, JOIN, ON or USING,
// which keeps the match linear in the statement's length.
const LIST_END = "FROM|JOIN|WHERE|GROUP|ORDER|HAVING|LIMIT|WINDOW|UNION|EXCEPT|INTERSECT|ON|USING|SET|VALUES|RETURNING|SELECT";
const CORE_RE = new RegExp(
  String.raw`(?:\b(?:FROM|JOIN|INTO|UPDATE(?:\s+OR\s+(?:ROLLBACK|ABORT|REPLACE|FAIL|IGNORE))?|TABLE|ON)` +
    String.raw`(?:\s+|(?=["'\`\[(]))(?:IF\s+(?:NOT\s+)?EXISTS(?:\s+|(?=["'\`\[])))?(?:\(\s*)*` +
    String.raw`|\b(?:(?:FROM|JOIN)(?=[\s"'\`\[(])|ON(?=[\s"'\`\[(])(?!\s*(?:CONFLICT|DELETE|UPDATE)\b)|USING\s*\([^()]*\))(?:(?!\b(?:${LIST_END})\b)(?:[^;()]|\([^()]*\)))*?,\s*(?:\(\s*)*|\btable_info\s*\(\s*)` +
    String.raw`(?:["'\`\[]?main["'\`\]]?\s*\.\s*)?["'\`\[]?(${CORE_TABLES.join("|")})\b`,
  "i",
);

/** The SQL with comments blanked and string values emptied, read in one pass so that `--` or
 *  `/*` inside a string is text, not a comment. A single-quoted bare word stays: SQLite reads
 *  `FROM 'plays'` as a table name. Quoted identifiers ("…", `…`, […]) stay as written. */
function codeOf(sql) {
  const s = String(sql ?? "");
  let out = "";
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "-" && s[i + 1] === "-") {
      const nl = s.indexOf("\n", i);
      i = nl < 0 ? s.length : nl;
      out += " ";
    } else if (c === "/" && s[i + 1] === "*") {
      const end = s.indexOf("*/", i + 2);
      i = end < 0 ? s.length : end + 2;
      out += " ";
    } else if (c === "'" || c === '"' || c === "`" || c === "[") {
      const close = c === "[" ? "]" : c;
      let j = i + 1;
      // A quote doubled inside the quotes is the quote itself ('it''s'); brackets don't escape.
      while (j < s.length && (s[j] !== close || (c !== "[" && s[j + 1] === close && ++j))) j++;
      const text = s.slice(i, j + 1);
      out += c === "'" && !/^'\w+'$/.test(text) ? "''" : text;
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** The core table a statement names, or null. Comments and string values are stripped first. */
export function namesCoreTable(sql) {
  return codeOf(sql).match(CORE_RE)?.[1] ?? null;
}

/** The first statement in a hrana request body that names a core table, or null. Covers
 *  execute, batch (and /v3/cursor) steps, sequence (executeMultiple) and describe, with
 *  store_sql ids resolved within the request, plus the legacy `{statements}` body. A sql_id
 *  the request never defined can't be read, so it counts as core: fail closed. */
export function coreStatement(body) {
  const stored = new Map();
  for (const r of body?.requests ?? []) if (r?.type === "store_sql") stored.set(r.sql_id, r.sql);
  const texts = [];
  const take = (x) => {
    if (!x) return;
    if (typeof x.sql === "string") texts.push(x.sql);
    else if (x.sql_id != null) texts.push(stored.has(x.sql_id) ? stored.get(x.sql_id) : null);
  };
  for (const r of body?.requests ?? []) {
    if (r?.type === "execute") take(r.stmt);
    else if (r?.type === "batch") for (const st of r.batch?.steps ?? []) take(st?.stmt);
    else if (r?.type === "sequence" || r?.type === "describe") take(r);
  }
  for (const st of body?.batch?.steps ?? []) take(st?.stmt);
  for (const st of Array.isArray(body?.statements) ? body.statements : []) {
    texts.push(typeof st === "string" ? st : String(st?.q ?? ""));
  }
  for (const t of texts) {
    if (t === null) return "(a sql_id this request did not store)";
    // A sequence is several statements in one string; a match anywhere in it fences it.
    if (namesCoreTable(t)) return t;
  }
  return null;
}

// HRANA OVER PROTOBUF (lane 72738, QUEUE 71547-1; 71590 DECIDED.md Q17). sqld answers
// `GET /v3-protobuf` 200 (lane 72722, Dec 23), so a client that opens hrana at version 3 posts
// protobuf bodies to /v3-protobuf/pipeline and /v3-protobuf/cursor. The fence and the meter read
// them into the JSON shapes above and treat them alike; they never refuse one for its encoding.
// Field numbers: libsql-hrana's src/proto.rs and src/protobuf.rs (StmtResult rows_read = 6,
// rows_written = 7, query_duration_ms = 8). As in prost, a repeated singular message merges into
// the one before it and a repeated scalar keeps the last value. A body the reader cannot parse
// (a group, a cut field) is core while the fence is on: fail closed.
const PROTO_PATH = /\/v3-protobuf\/(pipeline|cursor)$/;

/** The path of a request URL without its query string (sqld routes on the path alone). */
function pathOf(url) {
  return String(url ?? "").split("?")[0];
}

/** One protobuf message's fields, in order: {tag, wt, v} with v a BigInt (varint), a Buffer
 *  (length-delimited) or the 8 or 4 raw bytes (fixed64, fixed32). Throws on a malformed body. */
function protoFields(buf) {
  const out = [];
  let i = 0;
  const varint = () => {
    let v = 0n;
    for (let shift = 0n; ; shift += 7n) {
      if (i >= buf.length || shift > 63n) throw new Error("protobuf: bad varint");
      const b = buf[i++];
      v |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) return v;
    }
  };
  const take = (n) => {
    if (n < 0 || i + n > buf.length) throw new Error("protobuf: field past the end");
    const v = buf.subarray(i, i + n);
    i += n;
    return v;
  };
  while (i < buf.length) {
    const key = varint();
    const tag = Number(key >> 3n);
    const wt = Number(key & 7n);
    if (tag === 0) throw new Error("protobuf: tag 0");
    if (wt === 0) out.push({ tag, wt, v: varint() });
    else if (wt === 1) out.push({ tag, wt, v: take(8) });
    else if (wt === 2) out.push({ tag, wt, v: take(Number(varint())) });
    else if (wt === 5) out.push({ tag, wt, v: take(4) });
    else throw new Error(`protobuf: wire type ${wt}`);
  }
  return out;
}

const pbString = (f) => (f.wt === 2 ? f.v.toString("utf8") : null);
const pbInt32 = (f) => (f.wt === 0 ? Number(BigInt.asIntN(32, f.v)) : null);
const pbUint = (f) => (f.wt === 0 ? Number(f.v) : null);
const pbDouble = (f) => (f.wt === 1 ? f.v.readDoubleLE(0) : null);
const pbMsg = (f) => (f.wt === 2 ? f.v : Buffer.alloc(0));

/** Stmt (sql 1, sql_id 2), SequenceStreamReq and DescribeStreamReq (the same two fields). */
function pbStmtInto(o, buf) {
  for (const f of protoFields(buf)) {
    if (f.tag === 1) o.sql = pbString(f);
    else if (f.tag === 2) o.sql_id = pbInt32(f);
  }
  return o;
}

/** Batch (steps 1) -> {steps: [{stmt}]}; BatchStep's stmt is field 2. */
function pbBatchInto(o, buf) {
  o.steps ??= [];
  for (const f of protoFields(buf)) {
    if (f.tag !== 1) continue;
    const step = {};
    for (const g of protoFields(pbMsg(f))) if (g.tag === 2) step.stmt = pbStmtInto(step.stmt ?? {}, pbMsg(g));
    o.steps.push(step);
  }
  return o;
}

const PB_REQUEST_TYPES = ["", "close", "execute", "batch", "sequence", "describe", "store_sql", "close_sql", "get_autocommit"];

/** StreamRequest, a oneof: the same variant again merges, another replaces (prost's rule). */
function pbStreamRequest(buf) {
  let r = { type: "none" };
  for (const f of protoFields(buf)) {
    const type = PB_REQUEST_TYPES[f.tag];
    if (!type) continue;
    if (r.type !== type) r = { type };
    const body = pbMsg(f);
    if (type === "execute") {
      for (const g of protoFields(body)) if (g.tag === 1) r.stmt = pbStmtInto(r.stmt ?? {}, pbMsg(g));
    } else if (type === "batch") {
      for (const g of protoFields(body)) if (g.tag === 1) r.batch = pbBatchInto(r.batch ?? {}, pbMsg(g));
    } else if (type === "sequence" || type === "describe") {
      pbStmtInto(r, body);
    } else if (type === "store_sql") {
      for (const g of protoFields(body)) {
        if (g.tag === 1) r.sql_id = pbInt32(g);
        else if (g.tag === 2) r.sql = pbString(g);
      }
    }
  }
  return r;
}

/** A /v3-protobuf request body in the JSON body's shape: PipelineReqBody (requests 2) or
 *  CursorReqBody (batch 2). */
export function protoRequest(urlPath, buf) {
  const cursor = pathOf(urlPath).endsWith("/cursor");
  const body = cursor ? {} : { requests: [] };
  for (const f of protoFields(buf)) {
    if (f.tag === 1) body.baton = pbString(f);
    else if (f.tag === 2 && cursor) body.batch = pbBatchInto(body.batch ?? {}, pbMsg(f));
    else if (f.tag === 2) body.requests.push(pbStreamRequest(pbMsg(f)));
  }
  return body;
}

/** StmtResult's counters (rows_read 6, rows_written 7, query_duration_ms 8). */
function pbStmtResult(buf) {
  const r = { rows_read: 0, rows_written: 0, query_duration_ms: 0 };
  for (const f of protoFields(buf)) {
    if (f.tag === 6) r.rows_read = pbUint(f);
    else if (f.tag === 7) r.rows_written = pbUint(f);
    else if (f.tag === 8) r.query_duration_ms = pbDouble(f);
  }
  return r;
}

/** A /v3-protobuf/pipeline response in the JSON response's shape: PipelineRespBody's results
 *  (3) are StreamResult {ok 1: StreamResponse}; execute (2) holds a StmtResult at 1, batch (3)
 *  a BatchResult at 1 whose step_results (1) are map entries {key 1, StmtResult 2}. */
function protoPipelineResponse(buf) {
  const results = [];
  for (const f of protoFields(buf)) {
    if (f.tag !== 3) continue;
    let res = { type: "error" };
    for (const ok of protoFields(pbMsg(f))) {
      if (ok.tag !== 1) continue;
      res = { type: "ok", response: {} };
      for (const r of protoFields(pbMsg(ok))) {
        if (r.tag === 2) {
          for (const g of protoFields(pbMsg(r))) if (g.tag === 1) res.response = { type: "execute", result: pbStmtResult(pbMsg(g)) };
        } else if (r.tag === 3) {
          const stepResults = [];
          for (const g of protoFields(pbMsg(r))) {
            if (g.tag !== 1) continue;
            for (const e of protoFields(pbMsg(g))) {
              if (e.tag !== 1) continue;
              let key = 0;
              let val = null;
              for (const kv of protoFields(pbMsg(e))) {
                if (kv.tag === 1) key = pbUint(kv);
                else if (kv.tag === 2) val = pbStmtResult(pbMsg(kv));
              }
              stepResults[key] = val;
            }
          }
          res.response = { type: "batch", result: { step_results: stepResults } };
        }
      }
    }
    results.push(res);
  }
  return { results };
}

/** A /v3-protobuf/cursor response: a length-prefixed CursorRespBody, then length-prefixed
 *  CursorEntry messages (step_begin 1 {step 1}, step_end 2), as the JSON cursor's entries.
 *  sqld's StepEndEntry carries no counters, so a step's rows are 0 here, as the JSON path
 *  reads a step_end without them. */
function protoCursorEntries(buf) {
  const entries = [];
  let i = 0;
  let header = true;
  while (i < buf.length) {
    let n = 0n;
    for (let shift = 0n; ; shift += 7n) {
      if (i >= buf.length || shift > 63n) throw new Error("protobuf: bad cursor frame");
      const b = buf[i++];
      n |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) break;
    }
    if (i + Number(n) > buf.length) throw new Error("protobuf: cursor frame past the end");
    const item = buf.subarray(i, i + Number(n));
    i += Number(n);
    if (header) {
      header = false; // CursorRespBody (baton, base_url)
      continue;
    }
    for (const f of protoFields(item)) {
      if (f.tag === 1) {
        let step = 0;
        for (const g of protoFields(pbMsg(f))) if (g.tag === 1) step = pbUint(g);
        entries.push({ type: "step_begin", step });
      } else if (f.tag === 2) {
        entries.push({ type: "step_end", ...pbStmtResult(pbMsg(f)) });
      }
    }
  }
  return entries;
}

const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });

/** Whitespace-collapsed SQL plus a short hash of it: the key a rollup groups by. */
function fingerprint(sql) {
  const norm = String(sql ?? "").replace(/\s+/g, " ").trim();
  const h = crypto.createHash("sha1").update(norm).digest("hex").slice(0, 10);
  return { fp: h, sql: norm.slice(0, 160) };
}

/** The statements a hrana request carries, in result order. */
function requestStmts(body) {
  const stmts = [];
  const pushBatch = (b) => {
    for (const s of b?.steps ?? []) stmts.push(s?.stmt ?? null);
  };
  if (Array.isArray(body?.requests)) {
    for (const r of body.requests) {
      if (r?.type === "execute") stmts.push(r.stmt ?? null);
      else if (r?.type === "batch") pushBatch(r.batch);
      else stmts.push(undefined); // close / sequence / describe…: no per-statement result
    }
  } else if (body?.batch) {
    pushBatch(body.batch); // /v3/cursor
  }
  return stmts;
}

/** Pair each statement with the counters sqld reported for it. `decoded` is a protobuf
 *  response already read into the JSON shape (the cursor's entries, or the pipeline's body). */
function measure(urlPath, reqBody, resText, decoded = null) {
  const out = [];
  // Batches (and transactions) send their SQL once as `store_sql` and then refer to it by id.
  const stored = new Map();
  for (const r of reqBody?.requests ?? []) if (r?.type === "store_sql") stored.set(r.sql_id, r.sql);
  const add = (stmt, res) => {
    if (!res) return;
    const text = stmt?.sql ?? (stmt?.sql_id != null ? (stored.get(stmt.sql_id) ?? `sql_id:${stmt.sql_id}`) : "");
    const { fp, sql } = fingerprint(text);
    out.push({ fp, sql, rr: res.rows_read ?? 0, rw: res.rows_written ?? 0, qms: res.query_duration_ms ?? null });
  };
  const stmts = requestStmts(reqBody);
  if (urlPath.endsWith("/cursor")) {
    // NDJSON: first line is the cursor header, then step_begin/row/step_end entries.
    let i = 0;
    const steps = reqBody?.batch?.steps ?? [];
    const entries = decoded ?? resText.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));
    for (const e of entries) {
      if (e.type === "step_begin") i = e.step;
      if (e.type === "step_end") add(steps[i]?.stmt, e);
    }
    return out;
  }
  const json = decoded ?? JSON.parse(resText);
  let si = 0;
  for (const [k, r] of (json.results ?? []).entries()) {
    const reqItem = reqBody?.requests?.[k];
    const resp = r?.response;
    if (reqItem?.type === "execute") {
      add(stmts[si], resp?.result);
      si++;
    } else if (reqItem?.type === "batch") {
      const steps = reqItem.batch?.steps ?? [];
      const results = resp?.result?.step_results ?? [];
      steps.forEach((s, j) => add(s?.stmt, results[j]));
      si += steps.length;
    } else {
      si++;
    }
  }
  return out;
}

function logLine(entry) {
  const day = entry.ts.slice(0, 10);
  fs.appendFile(path.join(LOG_DIR, `${day}.jsonl`), JSON.stringify(entry) + "\n", () => {});
}

function decode(buf, enc) {
  if (enc === "gzip") return zlib.gunzipSync(buf);
  if (enc === "br") return zlib.brotliDecompressSync(buf);
  if (enc === "deflate") return zlib.inflateSync(buf);
  return buf;
}

function fenced(req, reqBuf) {
  if (req.method !== "POST" || !fs.existsSync(FENCE_FILE)) return null;
  if (PROTO_PATH.test(pathOf(req.url))) {
    try {
      return coreStatement(protoRequest(req.url, reqBuf));
    } catch {
      return "(a protobuf body the fence could not read)";
    }
  }
  let body;
  try {
    body = JSON.parse(reqBuf.toString("utf8"));
  } catch {
    return null; // not a statement; sqld answers it as it would anyway
  }
  return coreStatement(body);
}

const server = http.createServer((req, res) => {
  const t0 = performance.now();
  const ts = new Date().toISOString();
  const reqChunks = [];
  req.on("data", (c) => reqChunks.push(c));
  req.on("end", () => {
    const reqBuf = Buffer.concat(reqChunks);
    const hit = fenced(req, reqBuf);
    if (hit) {
      res.writeHead(503, { "content-type": "text/plain" });
      res.end(
        `meter-proxy: core fence is on (${FENCE_FILE}). The app's core data lives on Turso now; ` +
          `this caller still points core statements at the Zenbook. docs/STORE_MIGRATION.md §6.8`,
      );
      const { fp, sql } = fingerprint(hit);
      logLine({ ts, path: req.url, status: 503, ms: Math.round(performance.now() - t0), fenced: { fp, sql } });
      return;
    }
    // One query-log line per request, however it ends: a complete response, a response sqld
    // started but whose body broke (a sqld restart, the 3 AM reboot), or no response at all.
    let logged = false;
    const logOnce = (entry) => {
      if (logged) return;
      logged = true;
      logLine(entry);
    };
    const up = http.request(
      { host: UHOST, port: UPORT, method: req.method, path: req.url, headers: req.headers, agent },
      (ures) => {
        res.writeHead(ures.statusCode ?? 502, ures.headers);
        const resChunks = [];
        let firstByteMs = null;
        const entryOf = () => ({
          ts,
          path: req.url,
          status: ures.statusCode,
          ms: Math.round(performance.now() - t0),
          ttfb: firstByteMs === null ? null : Math.round(firstByteMs),
          bytes: resChunks.reduce((n, c) => n + c.length, 0),
          funnel: req.headers["tailscale-funnel-request"] ? 1 : 0,
        });
        ures.on("data", (c) => {
          if (firstByteMs === null) firstByteMs = performance.now() - t0;
          resChunks.push(c);
          res.write(c);
        });
        ures.on("end", () => {
          res.end();
          const entry = entryOf();
          try {
            if (req.method === "POST" && PROTO_PATH.test(pathOf(req.url))) {
              const p = pathOf(req.url);
              const body = protoRequest(p, reqBuf);
              const raw = decode(Buffer.concat(resChunks), ures.headers["content-encoding"]);
              entry.stmts = measure(p, body, "", p.endsWith("/cursor") ? protoCursorEntries(raw) : protoPipelineResponse(raw));
            } else if (req.method === "POST" && /\/v[23]\/(pipeline|cursor)$/.test(req.url ?? "")) {
              const body = reqBuf.length ? JSON.parse(reqBuf.toString("utf8")) : null;
              const text = decode(Buffer.concat(resChunks), ures.headers["content-encoding"]).toString("utf8");
              entry.stmts = measure(req.url, body, text);
            }
          } catch (e) {
            entry.meterError = String(e).slice(0, 200);
          }
          logOnce(entry);
        });
        // A body cut short: sqld ran the statements, but their counters never arrived, so the
        // line carries a meterError (meter-report counts it in meter_errors) and no stmts.
        const broken = (e) => {
          if (ures.complete) return;
          res.destroy();
          logOnce({ ...entryOf(), meterError: String(e ?? "upstream response ended before its body did").slice(0, 200) });
        };
        ures.on("error", broken);
        ures.on("close", () => broken());
      },
    );
    up.on("error", (e) => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end(`meter-proxy upstream error: ${e.message}`);
      logOnce({ ts, path: req.url, status: 502, ms: Math.round(performance.now() - t0), meterError: String(e) });
    });
    up.end(reqBuf);
  });
});
server.keepAliveTimeout = 65_000;

// Run as a service, not when the test imports the classifier.
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  server.listen(Number(LPORT), LHOST, () =>
    console.log(
      `meter-proxy ${LHOST}:${server.address().port} -> ${UHOST}:${UPORT}, log ${LOG_DIR}, fence ${FENCE_FILE}`,
    ),
  );
}
