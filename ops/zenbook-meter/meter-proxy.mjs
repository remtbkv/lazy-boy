// lazyboy store meter: a pass-through proxy in front of sqld that logs, per request, the
// rows_read / rows_written / query_duration_ms sqld itself reports for every statement.
// These are libSQL's own counters — the exact numbers Turso bills on — so the read budget
// becomes a sum over this log instead of a model.
//
// Bytes are piped through untouched as they arrive; the meter only parses a COPY after the
// response ends, and any parse failure is logged and swallowed. A meter bug must never cost
// a query. A request body past MAX_BODY_BYTES is refused with 413.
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
// SQL statement in src/lib/db.ts. While it is on, a POST body the fence cannot read is answered
// 503 too: what it carries is unknown. With the fence off such a body goes to sqld, which
// answers it 400.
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

// The app's largest request to this store is one telemetry flush of 5,000 queued rows
// (TELEMETRY_QUEUE_MAX, src/lib/budget/telemetry-queue.ts): 3.1 MB as @libsql/client writes it
// with 200-character paths, about 85,000 fields in protobuf or 63,000 objects and arrays in JSON
// (lane 72747). Every bound below is over twice that. SQL text is bounded apart, because the classifier is the slow part (about 0.4 s a
// MB); a flush sends each distinct statement's text once, a few KB in all.
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_REQUEST_FIELDS = 175_000;
const MAX_FENCED_SQL_CHARS = 256 * 1024;
// Streams whose stored SQL is remembered. sqld closes a stream after 10 s idle; past this many the
// oldest is forgotten, and the fence refuses its stored ids.
const MAX_STREAMS = 200;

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

// serde reads a struct from a JSON array too (`{"requests":[["execute",["DELETE FROM plays"]]]}`
// runs on sqld), so a value of another shape than hrana's documented one is refused, not skipped.
/** `x` as an array, [] when absent; throws on anything else. */
function listOf(x) {
  if (x == null) return [];
  if (Array.isArray(x)) return x;
  throw new TypeError("hrana: not an array");
}

/** `x` as an object, null when absent; throws on anything else. */
function recordOf(x) {
  if (x == null) return null;
  if (typeof x === "object" && !Array.isArray(x)) return x;
  throw new TypeError("hrana: not an object");
}

/** `x` as a string, null when absent; throws on anything else. */
function textOf(x) {
  if (x == null || typeof x === "string") return x ?? null;
  throw new TypeError("hrana: not a string");
}

/** The first statement a hrana request body runs that names a core table, or null; throws on a
 *  body it cannot read. Covers execute, batch (and /v3/cursor) steps, sequence (executeMultiple)
 *  and describe, /v1/execute's `{stmt}`, plus the legacy `{statements}` body. `stored` is the SQL
 *  the stream held before this request (id -> text); the requests are walked in order, as sqld runs
 *  them, so each sql_id is judged by the text it holds at that point. A sql_id nothing is known
 *  about counts as core: fail closed. */
export function coreStatement(body, stored = new Map()) {
  const verdicts = new Map();
  let chars = 0;
  // A sequence is several statements in one string; a match anywhere in it fences it.
  const core = (sql) => {
    if (!verdicts.has(sql)) {
      chars += sql.length;
      if (chars > MAX_FENCED_SQL_CHARS) throw new RangeError("more SQL text than the fence reads");
      verdicts.set(sql, namesCoreTable(sql) ? sql : null);
    }
    return verdicts.get(sql);
  };
  const held = new Map(); // sql_id -> the core text it may hold, or null
  for (const [id, sql] of stored) held.set(id, core(sql));
  const judge = (x) => {
    const stmt = recordOf(x);
    const sql = textOf(stmt?.sql);
    if (sql !== null) return core(sql);
    if (stmt?.sql_id == null) return null;
    return held.has(stmt.sql_id) ? held.get(stmt.sql_id) : "(a sql_id this stream did not store)";
  };
  const judgeSteps = (batch) => {
    for (const st of listOf(recordOf(batch)?.steps)) {
      const hit = judge(recordOf(st)?.stmt);
      if (hit) return hit;
    }
    return null;
  };
  recordOf(body);
  for (const x of listOf(body?.requests)) {
    const r = recordOf(x);
    let hit = null;
    if (r?.type === "execute") hit = judge(r.stmt);
    else if (r?.type === "batch") hit = judgeSteps(r.batch);
    else if (r?.type === "sequence" || r?.type === "describe") hit = judge(r);
    // sqld refuses a store_sql on an id in use, but it also refuses a 51st text or one over 5 KB
    // and runs on, so the fence cannot tell which of two texts the id holds: core if either is.
    else if (r?.type === "store_sql") held.set(r.sql_id, held.get(r.sql_id) ?? core(textOf(r.sql) ?? ""));
    else if (r?.type === "close_sql") held.delete(r.sql_id);
    else textOf(r?.type);
    if (hit) return hit;
  }
  const hit = judge(body?.stmt) ?? judgeSteps(body?.batch);
  if (hit) return hit;
  for (const st of listOf(body?.statements)) {
    const legacy = core((typeof st === "string" ? st : textOf(recordOf(st)?.q)) ?? "");
    if (legacy) return legacy;
  }
  return null;
}

// STORED SQL ACROSS REQUESTS. sqld keeps a stream's store_sql texts until close_sql or the stream
// ends, and answers each request on a stream with the baton the next one must carry (sqld 0.24.32,
// hrana/http/stream.rs: a used baton is refused). So the texts are kept here under the baton sqld
// last answered with. Only a 200 from sqld adds one: a caller without the token stores nothing.
const streams = new Map(); // baton -> Map(sql_id -> text)

/** Move a stream's stored SQL from the baton just used to the one sqld answered with. */
function rememberStream(used, next, stored) {
  if (used != null) streams.delete(used);
  if (typeof next !== "string" || stored.size === 0) return;
  streams.set(next, stored);
  if (streams.size > MAX_STREAMS) streams.delete(streams.keys().next().value);
}

// HRANA OVER PROTOBUF (lane 72738, QUEUE 71547-1; 71590 DECIDED.md Q17). sqld answers
// `GET /v3-protobuf` 200 (lane 72722, Dec 23), so a client that opens hrana at version 3 posts
// protobuf bodies to /v3-protobuf/pipeline and /v3-protobuf/cursor. The fence and the meter read
// them into the JSON shapes above and treat them alike; they never refuse one for its encoding.
// Field numbers: libsql-hrana's src/proto.rs and src/protobuf.rs (StmtResult rows_read = 6,
// rows_written = 7, query_duration_ms = 8). As in prost, a repeated singular message merges into
// the one before it, a repeated scalar keeps the last value, an unknown field of any wire type
// (a group too) is skipped, and a known field of another wire type is an error. A body the reader
// cannot parse is core while the fence is on: fail closed.
const PROTO_PATH = /\/v3-protobuf\/(pipeline|cursor)$/;

/** The path of a request target, cut at the first `?` or `#`, as sqld's `http` crate cuts it
 *  before routing: `/v3-protobuf/pipeline#x` is the pipeline to sqld. */
function pathOf(url) {
  return String(url ?? "").split(/[?#]/, 1)[0];
}

const MAX_GROUP_DEPTH = 100; // prost's recursion limit

/** One protobuf message's fields, in order and one at a time: {tag, wt, v} with v a number or a
 *  BigInt (varint, BigInt past 7 bytes), a Buffer (length-delimited), the 8 or 4 raw bytes
 *  (fixed64, fixed32) or null (a group, skipped whole). Throws on a malformed body, and once
 *  `left.n` fields have been read across the messages that share `left`. */
function* protoFields(buf, left = { n: Infinity }) {
  let i = 0;
  const varint = () => {
    const start = i;
    let v = 0;
    let mul = 1;
    for (;;) {
      if (i >= buf.length || i - start > 9) throw new Error("protobuf: bad varint");
      const b = buf[i++];
      v += (b & 0x7f) * mul;
      mul *= 128;
      if (!(b & 0x80)) break;
    }
    if (i - start <= 7) return v; // below 2^49: exact as a number
    let big = 0n;
    for (let k = i - 1; k >= start; k--) big = (big << 7n) | BigInt(buf[k] & 0x7f);
    return big;
  };
  const take = (n) => {
    if (i + n > buf.length) throw new Error("protobuf: field past the end");
    const v = buf.subarray(i, i + n);
    i += n;
    return v;
  };
  const key = () => {
    if (--left.n < 0) throw new Error("protobuf: too many fields");
    const k = varint();
    if (typeof k !== "number" || k > 0xffffffff || k < 8) throw new Error("protobuf: bad key");
    return { tag: k >>> 3, wt: k & 7 };
  };
  const value = (tag, wt, depth) => {
    if (wt === 0) return varint();
    if (wt === 1) return take(8);
    if (wt === 2) return take(Number(varint()));
    if (wt === 5) return take(4);
    if (wt !== 3 || depth >= MAX_GROUP_DEPTH) throw new Error(`protobuf: wire type ${wt}`);
    for (;;) {
      const k = key();
      if (k.wt !== 4) value(k.tag, k.wt, depth + 1);
      else if (k.tag === tag) return null;
      else throw new Error("protobuf: unmatched group end");
    }
  };
  while (i < buf.length) {
    const { tag, wt } = key();
    yield { tag, wt, v: value(tag, wt, 0) };
  }
}

/** `f`'s value when it has wire type `wt`; prost refuses the message otherwise. */
function pbValue(f, wt) {
  if (f.wt !== wt) throw new Error(`protobuf: field ${f.tag} has wire type ${f.wt}`);
  return f.v;
}
const pbString = (f) => pbValue(f, 2).toString("utf8");
const pbInt32 = (f) => Number(BigInt.asIntN(32, BigInt(pbValue(f, 0))));
const pbUint = (f) => Number(pbValue(f, 0));
const pbDouble = (f) => pbValue(f, 1).readDoubleLE(0);
const pbMsg = (f) => pbValue(f, 2);

/** Stmt (sql 1, sql_id 2), SequenceStreamReq and DescribeStreamReq (the same two fields). */
function pbStmtInto(o, buf, left) {
  for (const f of protoFields(buf, left)) {
    if (f.tag === 1) o.sql = pbString(f);
    else if (f.tag === 2) o.sql_id = pbInt32(f);
  }
  return o;
}

/** Batch (steps 1) -> {steps: [{stmt}]}; BatchStep's stmt is field 2. */
function pbBatchInto(o, buf, left) {
  o.steps ??= [];
  for (const f of protoFields(buf, left)) {
    if (f.tag !== 1) continue;
    const step = {};
    for (const g of protoFields(pbMsg(f), left)) if (g.tag === 2) step.stmt = pbStmtInto(step.stmt ?? {}, pbMsg(g), left);
    o.steps.push(step);
  }
  return o;
}

const PB_REQUEST_TYPES = ["", "close", "execute", "batch", "sequence", "describe", "store_sql", "close_sql", "get_autocommit"];
// What prost gives StoreSqlStreamReq's and CloseSqlStreamReq's plain fields when they are left out.
const PB_DEFAULTS = { store_sql: { sql_id: 0, sql: "" }, close_sql: { sql_id: 0 } };

/** StreamRequest, a oneof: the same variant again merges, another replaces (prost's rule). */
function pbStreamRequest(buf, left) {
  let r = { type: "none" };
  for (const f of protoFields(buf, left)) {
    const type = PB_REQUEST_TYPES[f.tag];
    if (!type) continue;
    if (r.type !== type) r = { type, ...PB_DEFAULTS[type] };
    const body = pbMsg(f);
    if (type === "execute") {
      for (const g of protoFields(body, left)) if (g.tag === 1) r.stmt = pbStmtInto(r.stmt ?? {}, pbMsg(g), left);
    } else if (type === "batch") {
      for (const g of protoFields(body, left)) if (g.tag === 1) r.batch = pbBatchInto(r.batch ?? {}, pbMsg(g), left);
    } else if (type === "sequence" || type === "describe") {
      pbStmtInto(r, body, left);
    } else if (type === "store_sql" || type === "close_sql") {
      for (const g of protoFields(body, left)) {
        if (g.tag === 1) r.sql_id = pbInt32(g);
        else if (g.tag === 2 && type === "store_sql") r.sql = pbString(g);
      }
    }
  }
  return r;
}

/** A /v3-protobuf request body in the JSON body's shape: PipelineReqBody (requests 2) or
 *  CursorReqBody (batch 2). Throws past MAX_REQUEST_FIELDS fields, nested ones counted. */
export function protoRequest(urlPath, buf) {
  const left = { n: MAX_REQUEST_FIELDS };
  const cursor = pathOf(urlPath).endsWith("/cursor");
  const body = cursor ? {} : { requests: [] };
  for (const f of protoFields(buf, left)) {
    if (f.tag === 1) body.baton = pbString(f);
    else if (f.tag === 2 && cursor) body.batch = pbBatchInto(body.batch ?? {}, pbMsg(f), left);
    else if (f.tag === 2) body.requests.push(pbStreamRequest(pbMsg(f), left));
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

/** A /v3-protobuf/pipeline response in the JSON response's shape: PipelineRespBody's baton (1)
 *  and results (3), which are StreamResult {ok 1: StreamResponse}; execute (2) holds a StmtResult at 1, batch (3)
 *  a BatchResult at 1 whose step_results (1) are map entries {key 1, StmtResult 2}. */
function protoPipelineResponse(buf) {
  const results = [];
  let baton = null;
  for (const f of protoFields(buf)) {
    if (f.tag === 1) baton = pbString(f);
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
  return { baton, results };
}

/** A /v3-protobuf/cursor response: a length-prefixed CursorRespBody, then length-prefixed
 *  CursorEntry messages (step_begin 1 {step 1}, step_end 2), as the JSON cursor's lines: the
 *  header, then the entries. sqld's StepEndEntry carries no counters in either encoding. */
function protoCursorEntries(buf) {
  const entries = [];
  let i = 0;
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
    if (entries.length === 0) {
      const head = { baton: null }; // CursorRespBody (baton 1, base_url 2)
      for (const f of protoFields(item)) if (f.tag === 1) head.baton = pbString(f);
      entries.push(head);
      continue;
    }
    for (const f of protoFields(item)) {
      if (f.tag === 1) {
        let step = 0;
        for (const g of protoFields(pbMsg(f))) if (g.tag === 1) step = pbUint(g);
        entries.push({ type: "step_begin", step });
      } else if (f.tag === 2) {
        entries.push({ type: "step_end" });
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

/** Pair each statement with the counters sqld reported for it, and carry the stream's stored SQL
 *  (`before`, id -> text) past this request. `decoded` is a protobuf response already read into
 *  the JSON shape (the cursor's lines, or the pipeline's body). Rows sqld gave no counter for (a
 *  cursor's) are null, not 0. */
function measure(urlPath, reqBody, resText, before, decoded = null) {
  const out = [];
  // Batches (and transactions) send their SQL once as `store_sql` and then refer to it by id.
  const stored = new Map(before);
  const prints = new Map(); // one hash per distinct text, however many statements share it
  const add = (stmt, res, none = 0) => {
    if (!res) return;
    const text = stmt?.sql ?? (stmt?.sql_id != null ? (stored.get(stmt.sql_id) ?? `sql_id:${stmt.sql_id}`) : "");
    if (!prints.has(text)) prints.set(text, fingerprint(text));
    out.push({ ...prints.get(text), rr: res.rows_read ?? none, rw: res.rows_written ?? none, qms: res.query_duration_ms ?? null });
  };
  const addSteps = (batch, results) => (batch?.steps ?? []).forEach((s, j) => add(s?.stmt, results?.[j]));
  if (urlPath.endsWith("/cursor")) {
    // NDJSON: first line is the cursor header, then step_begin/row/step_end entries.
    let i = 0;
    const steps = reqBody?.batch?.steps ?? [];
    const entries = decoded ?? resText.split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line));
    for (const e of entries) {
      if (e.type === "step_begin") i = e.step;
      if (e.type === "step_end") add(steps[i]?.stmt, e, null);
    }
    return { stmts: out, baton: entries[0]?.baton, stored };
  }
  const json = decoded ?? JSON.parse(resText);
  if (urlPath.endsWith("/v1/execute")) add(reqBody?.stmt, json.result);
  else if (urlPath.endsWith("/v1/batch")) addSteps(reqBody?.batch, json.result?.step_results);
  for (const [k, r] of (json.results ?? []).entries()) {
    const reqItem = reqBody?.requests?.[k];
    if (reqItem?.type === "execute") add(reqItem.stmt, r?.response?.result);
    else if (reqItem?.type === "batch") addSteps(reqItem.batch, r?.response?.result?.step_results);
    else if (reqItem?.type === "store_sql" && r?.type === "ok") stored.set(reqItem.sql_id, reqItem.sql);
    else if (reqItem?.type === "close_sql") stored.delete(reqItem.sql_id);
  }
  return { stmts: out, baton: json.baton, stored };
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

/** A request body in the JSON shape, read by its path's encoding. Throws when it cannot be read,
 *  and past MAX_REQUEST_FIELDS protobuf fields, or JSON `{` and `[` (one inside a string counts). */
function readBody(urlPath, buf) {
  if (PROTO_PATH.test(urlPath)) return protoRequest(urlPath, buf);
  let opened = 0;
  for (let i = 0; i < buf.length; i++) if (buf[i] === 0x7b || buf[i] === 0x5b) opened++;
  if (opened > MAX_REQUEST_FIELDS) throw new RangeError("JSON: too many objects and arrays");
  return JSON.parse(buf.toString("utf8"));
}

/** What the fence refuses this request for, or null. */
function fenced(req, reqBuf) {
  if (req.method !== "POST" || !fs.existsSync(FENCE_FILE)) return null;
  try {
    const body = readBody(pathOf(req.url), reqBuf);
    return coreStatement(body, streams.get(body?.baton));
  } catch (e) {
    return `(a body the fence could not read: ${String(e.message).slice(0, 80)})`;
  }
}

const METERED_PATH = /\/v[23]\/(pipeline|cursor)$|\/v1\/(execute|batch)$/;

const server = http.createServer((req, res) => {
  const t0 = performance.now();
  const ts = new Date().toISOString();
  // One query-log line per request, however it ends: a complete response, a refusal, a response
  // sqld started but whose body broke (a sqld restart, the 3 AM reboot), or no response at all.
  let logged = false;
  const logOnce = (entry) => {
    if (logged) return;
    logged = true;
    logLine(entry);
  };
  const answer = (status, text, extra) => {
    if (res.headersSent) res.destroy();
    else res.writeHead(status, { "content-type": "text/plain" }).end(text);
    logOnce({ ts, path: req.url, status, ms: Math.round(performance.now() - t0), ...extra });
  };
  let up = null;
  /** Run a step of this request; a throw ends the request, never the proxy. */
  const guard = (status, step) => (...args) => {
    try {
      step(...args);
    } catch (e) {
      answer(status, `meter-proxy could not pass this request on: ${e.message}`, { meterError: String(e).slice(0, 200) });
      up?.destroy(); // give its socket back
    }
  };
  res.on("error", () => {}); // the caller went away

  const reqChunks = [];
  let size = 0;
  req.on("data", (c) => {
    if (size > MAX_BODY_BYTES) return; // refused: the rest is read and dropped
    size += c.length;
    if (size <= MAX_BODY_BYTES) return void reqChunks.push(c);
    reqChunks.length = 0;
    answer(413, `meter-proxy: request body over ${MAX_BODY_BYTES} bytes`, { meterError: "request body over the cap" });
  });
  req.on("end", guard(400, () => {
    if (size > MAX_BODY_BYTES) return;
    const reqBuf = Buffer.concat(reqChunks);
    const hit = fenced(req, reqBuf);
    if (hit) {
      const { fp, sql } = fingerprint(hit);
      answer(
        503,
        `meter-proxy: core fence is on (${FENCE_FILE}). The app's core data lives on Turso now; ` +
          `this caller still points core statements at the Zenbook, or sent a body the fence cannot read. ` +
          `docs/STORE_MIGRATION.md §6.8`,
        { fenced: { fp, sql } },
      );
      return;
    }
    up = http.request({ host: UHOST, port: UPORT, method: req.method, path: req.url, headers: req.headers, agent });
    up.on("response", guard(502, (ures) => {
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
          const p = pathOf(req.url);
          const proto = PROTO_PATH.test(p);
          // 401: sqld ran nothing, so there is nothing to meter.
          if (req.method === "POST" && ures.statusCode !== 401 && (proto || METERED_PATH.test(p))) {
            const body = reqBuf.length ? readBody(p, reqBuf) : null;
            const raw = decode(Buffer.concat(resChunks), ures.headers["content-encoding"]);
            const decoded = !proto ? null : p.endsWith("/cursor") ? protoCursorEntries(raw) : protoPipelineResponse(raw);
            const m = measure(p, body, proto ? "" : raw.toString("utf8"), streams.get(body?.baton), decoded);
            entry.stmts = m.stmts;
            if (ures.statusCode === 200) rememberStream(body?.baton, m.baton, m.stored);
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
    }));
    up.on("error", (e) => {
      if (logged) return;
      answer(502, `meter-proxy upstream error: ${e.message}`, { meterError: String(e) });
    });
    up.end(reqBuf);
  }));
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
