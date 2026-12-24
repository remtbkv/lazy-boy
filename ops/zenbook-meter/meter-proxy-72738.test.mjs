// Lane 72738, QUEUE 71547-1: sqld answers `GET /v3-protobuf` 200 (lane 72722), so a client that opens hrana at
// version 3 posts protobuf pipelines; per 71590 DECIDED.md Q17 the fence and the meter read them, never refuse them.
// The requests come from @libsql/hrana-client's own encoder (openHttp at protocol 3, as lane 71547's red demo); the
// stub sqld answers in sqld's encoding (libsql-hrana src/proto.rs: StmtResult rows_read 6, rows_written 7,
// query_duration_ms 8). Run: node --test ops/zenbook-meter/meter-proxy-72738.test.mjs. Loopback only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openHttp } from "@libsql/hrana-client";
import { coreStatement, protoRequest } from "./meter-proxy.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const CORE = "SELECT value FROM meta WHERE key = 'x'";
const TEL = "INSERT INTO api_log (ts) VALUES (1)";

// --- a little protobuf, for the stub's answers and hand-built bodies ---
const varint = (n) => {
  const out = [];
  let v = BigInt(n);
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
  return Buffer.from(out);
};
const key = (tag, wt) => varint((tag << 3) | wt);
const vField = (tag, n) => Buffer.concat([key(tag, 0), varint(n)]);
const lField = (tag, buf) => Buffer.concat([key(tag, 2), varint(buf.length), buf]);
const sField = (tag, s) => lField(tag, Buffer.from(s, "utf8"));
const dField = (tag, d) => {
  const b = Buffer.alloc(8);
  b.writeDoubleLE(d);
  return Buffer.concat([key(tag, 1), b]);
};
/** Top-level fields of a message: [{tag, v}] (length-delimited and varint only; enough for the stub). */
function fields(buf) {
  const out = [];
  let i = 0;
  const rv = () => {
    let v = 0n;
    for (let s = 0n; ; s += 7n) {
      const b = buf[i++];
      v |= BigInt(b & 0x7f) << s;
      if (!(b & 0x80)) return v;
    }
  };
  while (i < buf.length) {
    const k = Number(rv());
    if ((k & 7) === 2) {
      const n = Number(rv());
      out.push({ tag: k >> 3, v: buf.subarray(i, i + n) });
      i += n;
    } else out.push({ tag: k >> 3, v: rv() });
  }
  return out;
}

const COUNTERS = { rr: 41, rw: 2, qms: 1.5 };
const stmtResult = () =>
  Buffer.concat([vField(3, COUNTERS.rw), vField(6, COUNTERS.rr), vField(7, COUNTERS.rw), dField(8, COUNTERS.qms)]);

/** sqld's PipelineRespBody for a PipelineReqBody: one StreamResult per request. */
function answerPipeline(reqBody) {
  const results = [];
  for (const r of fields(reqBody).filter((f) => f.tag === 2)) {
    const [inner] = fields(r.v);
    let resp;
    if (inner.tag === 2) resp = lField(2, lField(1, stmtResult()));
    else if (inner.tag === 3) {
      const [batch] = fields(inner.v);
      const steps = fields(batch.v).filter((f) => f.tag === 1);
      const entries = steps.map((_, j) => lField(1, Buffer.concat([vField(1, j), lField(2, stmtResult())])));
      resp = lField(3, lField(1, Buffer.concat(entries)));
    } else resp = lField(inner.tag, Buffer.alloc(0)); // close, store_sql, close_sql: empty responses
    results.push(lField(3, lField(1, resp)));
  }
  return Buffer.concat([sField(1, "baton-1"), ...results]);
}

async function withProxy(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meter-72738-"));
  const fenceFile = path.join(dir, "FENCE_CORE");
  fs.writeFileSync(fenceFile, "");
  const logDir = path.join(dir, "log");
  const upstreamHits = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      upstreamHits.push({ method: req.method, url: req.url, type: req.headers["content-type"] });
      if (req.method === "GET" && req.url === "/v3-protobuf") return res.writeHead(200).end();
      if (req.method === "POST" && req.url === "/v3-protobuf/pipeline") {
        res.writeHead(200, { "content-type": "application/x-protobuf" });
        return res.end(answerPipeline(body));
      }
      if (req.method === "POST" && req.url === "/v3-protobuf/cursor") {
        // CursorRespBody, then step_begin {step 0} and step_end {affected_row_count 1}, each length-prefixed
        const frame = (b) => Buffer.concat([varint(b.length), b]);
        res.writeHead(200, { "content-type": "application/x-protobuf" });
        return res.end(Buffer.concat([frame(sField(1, "baton-1")), frame(lField(1, vField(1, 0))), frame(lField(2, vField(1, 1)))]));
      }
      res.writeHead(404).end();
    });
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const child = spawn(process.execPath, [path.join(here, "meter-proxy.mjs")], {
    env: { ...process.env, LISTEN: "127.0.0.1:0", UPSTREAM: `127.0.0.1:${upstream.address().port}`, LOG_DIR: logDir, FENCE_FILE: fenceFile },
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
  /** The log's lines once `done(lines)` holds (or 3 s pass): the proxy writes a line after the response ends. */
  const logLines = async (done) => {
    const t0 = Date.now();
    for (;;) {
      const files = fs.existsSync(logDir) ? fs.readdirSync(logDir) : [];
      const lines = files.flatMap((f) => fs.readFileSync(path.join(logDir, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
      if (done(lines) || Date.now() - t0 > 3000) return lines;
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  try {
    await fn({ url: `http://127.0.0.1:${port}`, port, upstreamHits, logLines });
  } finally {
    child.kill();
    upstream.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** One statement through a protocol-3 client: the error it ends with, or null. */
async function run(url, sql, batch = false) {
  const client = openHttp(url, undefined, undefined, undefined, 3);
  const stream = client.openStream();
  try {
    if (batch) {
      const b = stream.batch(false);
      b.step().run(TEL);
      b.step().run(sql);
      await b.execute();
    } else await stream.run(sql);
    return null;
  } catch (e) {
    return e;
  } finally {
    stream.close();
    client.close();
  }
}

test("fence on: a protobuf core statement gets 503, never reaches sqld, and is metered as fenced", async () => {
  await withProxy(async ({ url, upstreamHits, logLines }) => {
    const err = await run(url, CORE);
    assert.match(String(err), /503/);
    assert.deepEqual(
      upstreamHits.map((h) => `${h.method} ${h.url}`),
      ["GET /v3-protobuf"],
      "the probe passes; the protobuf pipeline does not",
    );
    const lines = await logLines((ls) => ls.some((l) => l.status === 503));
    const fenced = lines.find((l) => l.status === 503);
    assert.equal(fenced.path, "/v3-protobuf/pipeline");
    assert.equal(fenced.fenced.sql, CORE);
  });
});

test("fence on: a protobuf telemetry statement passes and is metered with sqld's counters", async () => {
  await withProxy(async ({ url, upstreamHits, logLines }) => {
    assert.equal(await run(url, TEL), null);
    const posted = upstreamHits.filter((h) => h.method === "POST");
    assert.ok(posted.length >= 1);
    assert.equal(posted[0].url, "/v3-protobuf/pipeline");
    assert.equal(posted[0].type, "application/x-protobuf");
    const lines = await logLines((ls) => ls.some((l) => l.path === "/v3-protobuf/pipeline" && l.stmts?.length));
    const metered = lines.find((l) => l.path === "/v3-protobuf/pipeline" && l.stmts?.length);
    assert.ok(metered, JSON.stringify(lines));
    assert.equal(metered.meterError, undefined);
    assert.equal(metered.status, 200);
    assert.deepEqual(metered.stmts.map(({ sql, rr, rw, qms }) => ({ sql, rr, rw, qms })), [{ sql: TEL, ...COUNTERS }]);
  });
});

test("fence on: a protobuf batch with a core step gets 503; an all-telemetry batch is metered per step", async () => {
  await withProxy(async ({ url, logLines }) => {
    assert.match(String(await run(url, CORE, true)), /503/);
    assert.equal(await run(url, TEL, true), null);
    const lines = await logLines((ls) => ls.some((l) => l.status === 503) && ls.some((l) => l.status === 200 && l.stmts?.length));
    assert.ok(lines.some((l) => l.status === 503 && l.fenced.sql === CORE));
    const metered = lines.find((l) => l.status === 200 && l.stmts?.length);
    assert.deepEqual(metered.stmts.map(({ sql, rr }) => ({ sql, rr })), [
      { sql: TEL, rr: COUNTERS.rr },
      { sql: TEL, rr: COUNTERS.rr },
    ]);
  });
});

test("protobuf request reader: store_sql ids, sequence, describe, cursor, and an unreadable body", async () => {
  const pipeline = (...reqs) => Buffer.concat(reqs.map((r) => lField(2, r)));
  const storeSql = (id, sql) => lField(6, Buffer.concat([vField(1, id), sField(2, sql)]));
  const execById = (id) => lField(2, lField(1, vField(2, id)));
  assert.equal(coreStatement(protoRequest("/v3-protobuf/pipeline", pipeline(storeSql(7, CORE), execById(7)))), CORE);
  assert.equal(coreStatement(protoRequest("/v3-protobuf/pipeline", pipeline(storeSql(7, TEL), execById(7)))), null);
  // a sql_id the request never stored: fail closed, as for JSON
  assert.match(coreStatement(protoRequest("/v3-protobuf/pipeline", pipeline(execById(9)))), /did not store/);
  assert.equal(coreStatement(protoRequest("/v3-protobuf/pipeline", pipeline(lField(4, sField(1, `${TEL}; ${CORE}`))))), `${TEL}; ${CORE}`);
  assert.equal(coreStatement(protoRequest("/v3-protobuf/pipeline", pipeline(lField(5, sField(1, CORE))))), CORE);
  // prost keeps the last value of a repeated scalar: the second sql is the one sqld runs
  const twoSql = lField(2, lField(1, Buffer.concat([sField(1, TEL), sField(1, CORE)])));
  assert.equal(coreStatement(protoRequest("/v3-protobuf/pipeline", pipeline(twoSql))), CORE);
  const cursor = lField(2, lField(1, lField(2, sField(1, CORE))));
  assert.equal(coreStatement(protoRequest("/v3-protobuf/cursor?x=1", cursor)), CORE);
  assert.throws(() => protoRequest("/v3-protobuf/pipeline", Buffer.from([0x12, 0x05, 0x0a])));
});

test("fence on: a protobuf cursor with a telemetry step passes and its step is metered", async () => {
  await withProxy(async ({ port, logLines }) => {
    const res = await fetch(`http://127.0.0.1:${port}/v3-protobuf/cursor`, {
      method: "POST",
      headers: { "content-type": "application/x-protobuf" },
      body: lField(2, lField(1, lField(2, sField(1, TEL)))),
    });
    assert.equal(res.status, 200);
    await res.arrayBuffer();
    const [line] = await logLines((ls) => ls.length >= 1);
    assert.equal(line.meterError, undefined);
    // sqld's StepEndEntry carries no counters (proto.rs), so the step's rows are unknown: null, not 0
    assert.deepEqual(line.stmts.map(({ sql, rr, rw }) => ({ sql, rr, rw })), [{ sql: TEL, rr: null, rw: null }]);
  });
});

test("fence on: a protobuf body the fence cannot read gets 503; a JSON v2 pipeline still passes", async () => {
  await withProxy(async ({ port, upstreamHits }) => {
    const res = await fetch(`http://127.0.0.1:${port}/v3-protobuf/pipeline`, {
      method: "POST",
      headers: { "content-type": "application/x-protobuf" },
      body: Buffer.from([0x12, 0x05, 0x0a]),
    });
    assert.equal(res.status, 503);
    const json = await fetch(`http://127.0.0.1:${port}/v2/pipeline`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ baton: null, requests: [{ type: "execute", stmt: { sql: TEL } }] }),
    });
    assert.equal(json.status, 404); // the stub serves no v2; what matters is that it got there
    assert.deepEqual(upstreamHits.map((h) => `${h.method} ${h.url}`), ["POST /v2/pipeline"]);
  });
});
