// Lane 72747: lane 72743's review tests of meter-proxy.mjs, then the tests of the fixes. Loopback only, stub upstream.
// Changed from the review's copy: the stub answers a pipeline as sqld does (a baton and one ok result per request;
// "{}" carries no baton, so no stream could be followed), and the two 16 MB tests wait for /health, which a busy
// proxy answers only after its parse, instead of polling for 20 s.
// Run: node --test ops/zenbook-meter/meter-proxy-72747.test.mjs   (METER=<path> tests another copy)
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const METER = process.env.METER ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "meter-proxy.mjs");
const { coreStatement, protoRequest } = await import(pathToFileURL(METER));
const CORE = "DELETE FROM plays";
const TEL = "INSERT INTO api_log (ts) VALUES (1)";
const varint = (n) => {
  const out = [];
  do { out.push((n & 0x7f) | (n > 0x7f ? 0x80 : 0)); n = Math.floor(n / 128); } while (n);
  return Buffer.from(out);
};
const v = (tag, n) => Buffer.concat([varint(tag * 8), varint(n)]);
const l = (tag, b) => Buffer.concat([varint(tag * 8 + 2), varint(b.length), b]);
const s = (tag, t) => l(tag, Buffer.from(t));
const pipeline = (...reqs) => Buffer.concat(reqs.map((r) => l(2, r)));
const exec = (sql) => l(2, l(1, s(1, sql)));
const execId = (id) => l(2, l(1, v(2, id)));
const store = (id, sql) => l(6, Buffer.concat([v(1, id), s(2, sql)]));
const closeSql = (id) => l(7, v(1, id));
const PB = "application/x-protobuf";

/** sqld's answer to a pipeline: the next baton (none after a close) and an ok result per request. */
let batons = 0;
function answerPipeline(url, buf) {
  const proto = url.startsWith("/v3-protobuf");
  let requests;
  try { requests = proto ? protoRequest("/v3-protobuf/pipeline", buf).requests : JSON.parse(buf).requests; } catch { return "{}"; }
  if (!Array.isArray(requests)) return "{}";
  const baton = requests.some((r) => r?.type === "close") ? null : `baton-${++batons}`;
  if (!proto) return JSON.stringify({ baton, results: requests.map((r) => ({ type: "ok", response: { type: r?.type, result: { rows_read: 1, rows_written: 0 } } })) });
  return Buffer.concat([...(baton ? [s(1, baton)] : []), ...requests.map(() => l(3, l(1, l(6, Buffer.alloc(0)))))]);
}

async function withProxy(fn, { heapMb, fence = true, reply = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meter-72743-"));
  const fenceFile = path.join(dir, "FENCE_CORE");
  if (fence) fs.writeFileSync(fenceFile, "");
  const seen = [];
  const upstream = http.createServer((req, res) => {
    const ch = [];
    req.on("data", (c) => ch.push(c));
    req.on("end", () => {
      const sent = Buffer.concat(ch);
      seen.push({ url: req.url, bytes: sent.length });
      const own = reply?.(req.url, sent);
      if (own != null) return res.writeHead(own.status ?? 200).end(own.body ?? own);
      if (req.url.endsWith("/pipeline")) return res.end(answerPipeline(req.url, sent));
      if (req.url.endsWith("/cursor")) {
        const f = (b) => Buffer.concat([varint(b.length), b]);
        return res.end(Buffer.concat([f(s(1, "b")), f(l(1, v(1, 0))), f(l(2, v(1, 1)))]));
      }
      res.end("{}");
    });
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const child = spawn(process.execPath, [...(heapMb ? [`--max-old-space-size=${heapMb}`] : []), METER], {
    env: { ...process.env, LISTEN: "127.0.0.1:0", UPSTREAM: `127.0.0.1:${upstream.address().port}`, LOG_DIR: path.join(dir, "log"), FENCE_FILE: fenceFile },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let err = "";
  child.stderr.on("data", (c) => (err += c));
  let exited = null;
  const gone = new Promise((r) => child.on("exit", (code, sig) => { exited = `${code ?? sig}`; r(); }));
  const port = await new Promise((resolve) => {
    let out = "";
    child.stdout.on("data", (c) => { out += c; const m = out.match(/meter-proxy 127\.0\.0\.1:(\d+)/); if (m) resolve(Number(m[1])); });
  });
  let last = null; // the last answer's body
  const post = async (p, body, type = "application/json", ms = 30000) => {
    try {
      const r = await fetch(`http://127.0.0.1:${port}${p}`, { method: "POST", headers: { "content-type": type }, body, signal: AbortSignal.timeout(ms) });
      last = Buffer.from(await r.arrayBuffer());
      return r.status;
    } catch (e) { return `no answer (${e.cause?.code ?? e.name})`; }
  };
  /** Bytes on a socket, for a request line or header that fetch will not send. */
  const raw = (head, body = Buffer.alloc(0)) => new Promise((resolve) => {
    const sock = net.connect(port, "127.0.0.1", () => sock.write(Buffer.concat([Buffer.from(head), body])));
    let got = "";
    sock.on("data", (c) => (got += c));
    sock.on("error", () => {});
    sock.on("close", () => resolve(got));
    setTimeout(() => sock.destroy(), 1500);
  });
  /** The baton in the last answer, from either encoding. */
  const baton = () => (last[0] === 0x7b ? JSON.parse(last).baton : last.subarray(2, 2 + last[1]).toString());
  /** True once the proxy answers /health, so whatever it was parsing is over; false when it died. */
  const settled = async () => typeof (await Promise.race([fetch(`http://127.0.0.1:${port}/health`).then((r) => r.status, () => null), gone])) === "number";
  const alive = async () => { await new Promise((r) => setTimeout(r, 300)); return exited === null; };
  const lines = async () => {
    await new Promise((r) => setTimeout(r, 300));
    const d = path.join(dir, "log");
    return fs.readdirSync(d).flatMap((f) => fs.readFileSync(path.join(d, f), "utf8").split("\n").filter(Boolean).map((x) => JSON.parse(x)));
  };
  try { await fn({ port, post, raw, alive, settled, baton, lines, seen, pid: child.pid, stderr: () => err.split("\n").filter((x) => /Error|FATAL/.test(x)).slice(0, 2).join(" | ") }); }
  finally { if (exited === null) child.kill(); await gone; upstream.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}

for (const [name, body] of [
  ["requests is an object", '{"requests":{}}'],
  ["batch.steps is a number", '{"batch":{"steps":5}}'],
  ["statements[].q cannot become a string", '{"statements":[{"q":{"toString":1,"valueOf":1}}]}'],
])
  test(`crash, JSON: ${name}`, () => withProxy(async ({ post, alive, stderr }) => {
    const st = await post("/v2/pipeline", body);
    assert.ok(await alive(), `the proxy died; client saw ${st}; ${stderr()}`);
  }));

test("crash: a Trailer header on a request without chunked encoding", () => withProxy(async ({ raw, alive, stderr }) => {
  await raw("GET /health HTTP/1.1\r\nHost: x\r\nTrailer: a\r\nConnection: close\r\n\r\n");
  assert.ok(await alive(), `the proxy died; ${stderr()}`);
}));

for (const fence of [true, false])
  test(`crash, protobuf: 16 MB of two-byte fields, 256 MB heap, fence ${fence ? "on" : "off"}`, () => withProxy(async ({ post, settled, stderr }) => {
    const st = await post("/v3-protobuf/pipeline", Buffer.alloc(16 << 20, Buffer.from([0x18, 0x00])), PB, 60000);
    assert.ok(await settled(), `the proxy died; client saw ${st}; ${stderr()}`);
  }, { heapMb: 256, fence }));

test("control: 16 MB JSON of small fields, 256 MB heap", () => withProxy(async ({ post, alive, stderr }) => {
  const st = await post("/v2/pipeline", `{"x":[${"0,".repeat((8 << 20) - 5)}0]}`, "application/json", 60000);
  assert.ok(await alive(), `the proxy died; client saw ${st}; ${stderr()}`);
}, { heapMb: 256 }));

test("fence, protobuf: a sql_id reused after close_sql hides the core text it first held", () => withProxy(async ({ post, seen }) => {
  const st = await post("/v3-protobuf/pipeline", pipeline(store(1, CORE), execId(1), closeSql(1), store(1, TEL)), PB);
  assert.deepEqual([st, seen.length], [503, 0]);
}));
test("fence, JSON: a sql_id reused after close_sql hides the core text it first held", () => withProxy(async ({ post, seen }) => {
  const requests = [{ type: "store_sql", sql_id: 1, sql: CORE }, { type: "execute", stmt: { sql_id: 1 } }, { type: "close_sql", sql_id: 1 }, { type: "store_sql", sql_id: 1, sql: TEL }];
  assert.deepEqual([await post("/v2/pipeline", JSON.stringify({ requests })), seen.length], [503, 0]);
}));
test("fence, JSON: hrana-over-HTTP 1's {stmt} body", () => withProxy(async ({ post, seen }) => {
  assert.deepEqual([await post("/v1/execute", JSON.stringify({ stmt: { sql: CORE } })), seen.length], [503, 0]);
}));
test("fence, protobuf: a #fragment in the request target", () => withProxy(async ({ raw, seen }) => {
  const body = pipeline(exec(CORE));
  const ans = await raw(`POST /v3-protobuf/pipeline#x HTTP/1.1\r\nHost: x\r\nContent-Type: ${PB}\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`, body);
  assert.deepEqual([ans.slice(9, 12), seen], ["503", []]);
}));
test("fence, protobuf: a core body sent chunked, one byte a chunk", () => withProxy(async ({ raw, seen }) => {
  const body = pipeline(exec(TEL), l(3, l(1, l(1, l(2, s(1, CORE))))));
  const chunks = Buffer.concat([...[...body].map((b) => Buffer.concat([Buffer.from("1\r\n"), Buffer.from([b]), Buffer.from("\r\n")])), Buffer.from("0\r\n\r\n")]);
  const ans = await raw(`POST /v3-protobuf/pipeline HTTP/1.1\r\nHost: x\r\nContent-Type: ${PB}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n`, chunks);
  assert.deepEqual([ans.slice(9, 12), seen], ["503", []]);
}));
test("telemetry, protobuf: a sql_id stored by an earlier pipeline of the stream passes", () => withProxy(async ({ post, baton }) => {
  assert.equal(await post("/v3-protobuf/pipeline", pipeline(store(1, TEL), execId(1)), PB), 200);
  assert.equal(await post("/v3-protobuf/pipeline", Buffer.concat([s(1, baton()), pipeline(execId(1))]), PB), 200);
}));
test("telemetry, protobuf: an unknown group field, which prost skips, passes", () => withProxy(async ({ post }) => {
  assert.equal(await post("/v3-protobuf/pipeline", Buffer.concat([pipeline(exec(TEL)), varint(9 * 8 + 3), varint(9 * 8 + 4)]), PB), 200);
}));
test("metering: a protobuf cursor step with no counters is marked unknown, not 0 rows", () => withProxy(async ({ post, lines }) => {
  await post("/v3-protobuf/cursor", l(2, l(1, l(2, s(1, "SELECT * FROM api_log")))), PB);
  const [line] = await lines();
  assert.ok(line.meterError || line.stmts[0].rr === null, `logged ${JSON.stringify(line.stmts)}`);
}));

// ── Lane 72747's own ────────────────────────────────────────────────────────────────────
// What sqld does with each body was checked against a local sqld 0.24.32, the Zenbook's version.

const jstore = (id, sql) => ({ type: "store_sql", sql_id: id, sql });
const jexec = (id) => ({ type: "execute", stmt: { sql_id: id } });
const jclose = (id) => ({ type: "close_sql", sql_id: id });
const json = (requests, baton = null) => JSON.stringify({ baton, requests });

test("fence: a body it cannot read is 503 and never reaches sqld; with the fence off sqld gets it", async () => {
  const bodies = ["{not json", "", "[]", '{"requests":{}}', '{"stmt":[]}'];
  await withProxy(async ({ post, seen }) => {
    for (const b of bodies) assert.equal(await post("/v2/pipeline", b), 503, b);
    assert.equal(await post("/proxy.Proxy/Execute", Buffer.from([0, 0, 0, 0, 1, 9])), 503);
    assert.deepEqual(seen, []);
  });
  await withProxy(async ({ post, seen, alive }) => {
    for (const b of bodies) assert.equal(await post("/v2/pipeline", b), 200, b);
    assert.equal(seen.length, bodies.length);
    assert.ok(await alive());
  }, { fence: false });
});

test("fence: a struct written as a JSON array, which sqld runs, is refused", () => withProxy(async ({ post, seen }) => {
  for (const [p, body] of [
    ["/v2/pipeline", [null, [["execute", [[CORE]]]]]],
    ["/v2/pipeline", { requests: [["execute", { sql: CORE }]] }],
    ["/v2/pipeline", { requests: [{ type: "execute", stmt: [CORE] }] }],
    ["/v3/cursor", { batch: [[[null, [CORE]]]] }],
    ["/v1/execute", [[CORE]]],
    ["/", [[CORE], null]],
  ]) assert.equal(await post(p, JSON.stringify(body)), 503, JSON.stringify(body));
  assert.deepEqual(seen, []);
}));

test("a header the proxy cannot forward gets a 400 and one log line; the next request passes", () => withProxy(async ({ raw, post, lines }) => {
  assert.equal((await raw("GET /health HTTP/1.1\r\nHost: x\r\nTrailer: a\r\nConnection: close\r\n\r\n")).slice(9, 12), "400");
  assert.equal(await post("/v2/pipeline", json([{ type: "execute", stmt: { sql: TEL } }])), 200);
  assert.deepEqual((await lines()).map((x) => [x.status, !!x.meterError]), [[400, true], [200, false]]);
}));

const FLUSH = 5200; // TELEMETRY_QUEUE_MAX rows and 200 of the meter's own
const jarg = { type: "text", value: "x".repeat(60) };
const jflush = json([jstore(0, TEL), { type: "batch", batch: { steps: Array.from({ length: FLUSH }, (_, i) => ({ condition: { type: "ok", step: i }, stmt: { sql_id: 0, args: Array(8).fill(jarg), want_rows: true } })) } }]);
const parg = l(3, l(4, Buffer.alloc(60, 120)));
const pflush = pipeline(l(6, s(2, TEL)), l(3, l(1, Buffer.concat(Array.from({ length: FLUSH }, (_, i) => l(1, Buffer.concat([l(1, v(1, i)), l(2, Buffer.concat([v(2, 0), ...Array(8).fill(parg), v(5, 1)]))])))))));
test("body cap: the app's largest flush passes in both encodings; 8 MiB passes, one byte more is 413", () => withProxy(async ({ post, seen, lines }) => {
  assert.ok(jflush.length > 3_000_000 && pflush.length > 2_000_000);
  assert.equal(await post("/v2/pipeline", jflush), 200);
  assert.equal(await post("/v3-protobuf/pipeline", pflush, PB), 200);
  const small = json([{ type: "execute", stmt: { sql: TEL } }]);
  assert.equal(await post("/v2/pipeline", small.padEnd(8 << 20)), 200);
  assert.equal(await post("/v2/pipeline", small.padEnd((8 << 20) + 1)), 413);
  assert.equal(seen.length, 3);
  const refused = (await lines()).filter((x) => x.status === 413);
  assert.deepEqual(refused.map((x) => x.meterError), ["request body over the cap"]);
}));

test("fence: more than 175,000 protobuf fields or JSON objects, or 256K characters of SQL, is refused", () => withProxy(async ({ post, seen }) => {
  assert.equal(await post("/v3-protobuf/pipeline", Buffer.alloc(350_002, Buffer.from([0x18, 0])), PB), 503);
  assert.equal(await post("/v2/pipeline", `{"requests":[],"x":[${"{},".repeat(175_000)}0]}`), 503);
  assert.equal(await post("/v2/pipeline", json([{ type: "execute", stmt: { sql: `${TEL} -- ${"x".repeat(256 * 1024)}` } }])), 503);
  assert.deepEqual(seen, []);
}));

// The bodies and the stub's answers are built up front as buffers: this process runs the stub and the ping too, and
// its own parsing must not count as the proxy's. Best of three, for a machine busy with other work: a body that
// stalls the proxy does so every time. Lane 72743's report measured 3.5 to 7.3 s here before the fix.
const bulk = (n) => Array.from({ length: n }, () => ({ type: "execute", stmt: { sql_id: 1 } }));
const steps = (n) => Buffer.from(JSON.stringify({ baton: null, results: [{ type: "ok" }, { type: "ok", response: { type: "batch", result: { step_results: Array(n).fill({ rows_read: 1 }) } } }] }));
for (const [name, p, body, answer = { status: 401, body: "no" }] of [
  ["8 MiB of two-byte protobuf fields", "/v3-protobuf/pipeline", Buffer.alloc(8 << 20, Buffer.from([0x18, 0]))],
  ["8 MB in one protobuf group", "/v3-protobuf/pipeline", Buffer.concat([varint(9 * 8 + 3), Buffer.alloc(8_000_000, Buffer.from([0x18, 0]))])],
  ["one 8 MB statement", "/v2/pipeline", json([{ type: "execute", stmt: { sql: "FROM a, ".repeat(1_000_000) } }])],
  ["150,000 executes of one 5 KB stored text", "/v2/pipeline", json([jstore(1, "SELECT 1 -- ".padEnd(5000, "x")), ...bulk(150_000)])],
  ["87,000 of them, just under the object cap", "/v2/pipeline", json([jstore(1, "SELECT 1 -- ".padEnd(5000, "x")), ...bulk(87_000)])],
  ["the 5,200-row flush", "/v2/pipeline", jflush, steps(FLUSH)],
])
  test(`stall: ${name} holds up another request for under 0.5 s`, () => withProxy(async ({ port, post }) => {
    const sent = Buffer.from(body);
    const tries = [];
    while (tries.length < 3 && !tries.some((ms) => ms < 500)) {
      let worst = 0;
      let on = true;
      const ping = (async () => {
        while (on) {
          const t = performance.now();
          await (await fetch(`http://127.0.0.1:${port}/health`)).arrayBuffer();
          worst = Math.max(worst, performance.now() - t);
          await new Promise((r) => setTimeout(r, 2));
        }
      })();
      await post(p, sent);
      await new Promise((r) => setTimeout(r, 100));
      on = false;
      await ping;
      tries.push(Math.round(worst));
    }
    assert.ok(tries.some((ms) => ms < 500), `worst concurrent request, by try: ${tries} ms`);
  }, { reply: () => answer }));

test("metering: a 401 leaves one line with no statements and no meter error", () => withProxy(async ({ post, lines }) => {
  assert.equal(await post("/v2/pipeline", json([{ type: "execute", stmt: { sql: TEL } }])), 401);
  assert.deepEqual((await lines()).map((x) => [x.status, x.stmts, x.meterError]), [[401, undefined, undefined]]);
}, { reply: () => ({ status: 401, body: "no" }) }));

test("stored SQL is followed across a stream's requests, whichever encoding stored it", () => withProxy(async ({ post, baton, seen, lines }) => {
  assert.equal(await post("/v2/pipeline", json([jstore(1, TEL), jstore(2, CORE)])), 200); // storing runs nothing
  const first = baton();
  assert.equal(await post("/v3-protobuf/pipeline", Buffer.concat([s(1, first), pipeline(execId(1))]), PB), 200);
  const second = baton();
  assert.equal(await post("/v2/pipeline", json([jexec(2)], second)), 503, "id 2 holds core text");
  assert.equal(await post("/v2/pipeline", json([jclose(2), jstore(2, TEL), jexec(2)], second)), 200);
  const third = baton();
  assert.equal(await post("/v3/cursor", JSON.stringify({ baton: third, batch: { steps: [{ stmt: { sql_id: 9 } }] } })), 503, "never stored");
  assert.equal(await post("/v2/pipeline", json([jclose(1), jexec(1)], third)), 503, "closed");
  assert.equal(await post("/v2/pipeline", json([jexec(1)], first)), 503, "a used baton");
  assert.equal(await post("/v2/pipeline", json([jexec(1)], "never-issued")), 503);
  assert.equal(await post("/v2/pipeline", json([jexec(1)])), 503, "another stream's id");
  assert.equal(seen.length, 3);
  const metered = (await lines()).filter((x) => x.status === 200).at(-1);
  assert.deepEqual(metered.stmts.map((x) => x.sql), [TEL]);
}));

test("stored SQL: a text sqld refused to store is not held, and an id two texts may hold is core if either is", async () => {
  await withProxy(async ({ post, baton }) => {
    assert.equal(await post("/v2/pipeline", json([jstore(1, TEL), jstore(2, TEL)])), 200);
    const b = baton();
    assert.equal(await post("/v2/pipeline", json([jexec(2)], b)), 503, "sqld answered an error for id 2");
    assert.equal(await post("/v2/pipeline", json([jexec(1)], b)), 200);
  }, { reply: () => JSON.stringify({ baton: "b", results: [{ type: "ok", response: { type: "store_sql" } }, { type: "error", error: { message: "SQL_STORE_TOO_MANY" } }] }) });
  assert.equal(coreStatement({ requests: [jstore(1, TEL), jstore(1, CORE), jexec(1)] }), CORE);
  assert.equal(coreStatement({ requests: [jstore(1, TEL), jexec(1), jclose(1), jstore(1, CORE)] }), null, "stored, never run");
});

test("protobuf: store_sql without its sql_id field stores id 0, and a group in a known field is an error", () => {
  assert.equal(coreStatement(protoRequest("/v3-protobuf/pipeline", pipeline(l(6, s(2, CORE)), execId(0)))), CORE);
  assert.equal(coreStatement(protoRequest("/v3-protobuf/pipeline", pipeline(l(6, s(2, TEL)), execId(0)))), null);
  const group = (tag, inner = Buffer.alloc(0), end = tag) => Buffer.concat([varint(tag * 8 + 3), inner, varint(end * 8 + 4)]);
  assert.equal(coreStatement(protoRequest("/v3-protobuf/pipeline", Buffer.concat([group(9, Buffer.concat([v(1, 5), group(3)])), pipeline(exec(CORE))]))), CORE);
  for (const bad of [group(2), group(9, undefined, 8), varint(9 * 8 + 3), varint(9 * 8 + 4), Buffer.alloc(202, varint(9 * 8 + 3))])
    assert.throws(() => protoRequest("/v3-protobuf/pipeline", bad), /protobuf/);
});

test("/v1/execute and /v1/batch telemetry passes and is metered", () => {
  const result = { rows_read: 7, rows_written: 1, query_duration_ms: 0.5 };
  return withProxy(async ({ post, lines }) => {
    assert.equal(await post("/v1/execute", JSON.stringify({ stmt: { sql: TEL } })), 200);
    assert.equal(await post("/v1/batch", JSON.stringify({ batch: { steps: [{ stmt: { sql: TEL } }] } })), 200);
    for (const x of await lines()) assert.deepEqual(x.stmts?.map((y) => [y.sql, y.rr, y.rw, y.qms]), [[TEL, 7, 1, 0.5]], x.path);
  }, { reply: (url) => JSON.stringify({ result: url === "/v1/execute" ? result : { step_results: [result] } }) });
});

test("metering: a query or a fragment after the path does not hide a pipeline or a JSON cursor's unknown rows", () => withProxy(async ({ post, raw, lines }) => {
  assert.equal(await post("/v2/pipeline?x=1", json([{ type: "execute", stmt: { sql: TEL } }])), 200);
  const cursor = JSON.stringify({ batch: { steps: [{ stmt: { sql: TEL } }] } });
  await raw(`POST /v3/cursor#x HTTP/1.1\r\nHost: x\r\nContent-Length: ${cursor.length}\r\nConnection: close\r\n\r\n`, Buffer.from(cursor));
  assert.deepEqual((await lines()).map((x) => x.stmts?.map((y) => [y.sql, y.rr])), [[[TEL, 1]], [[TEL, null]]]);
}, { reply: (url) => (url.includes("cursor") ? '{"baton":null}\n{"type":"step_begin","step":0}\n{"type":"step_end","affected_row_count":1}\n' : JSON.stringify({ baton: null, results: [{ type: "ok", response: { type: "execute", result: { rows_read: 1 } } }] })) }));
