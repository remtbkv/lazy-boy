// Lane 70212's hand-mutant gaps in meter-proxy.mjs: request shapes the fence reads that no test
// sends, and the counting path (v3, batch step results, cursor, gzip) the read budget sums.
// Run: node --test ops/zenbook-meter/meter-proxy-70212.test.mjs. Loopback only: the proxy runs
// in front of a stub upstream, its fence file and log dir in a temp dir.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { coreStatement } from "./meter-proxy.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const CORE = "SELECT value FROM meta WHERE key = ?";
const TEL = "INSERT INTO api_log (ts) VALUES (?)";

test("fence: a describe request and the legacy {statements} body", () => {
  const pipeline = (...requests) => ({ baton: null, requests });
  // P09
  assert.equal(coreStatement(pipeline({ type: "describe", sql: CORE })), CORE);
  assert.equal(coreStatement(pipeline({ type: "describe", sql: TEL })), null);
  // P10: sqld's v1 body, a string or a {q} per statement
  assert.equal(coreStatement({ statements: [TEL, CORE] }), CORE);
  assert.equal(coreStatement({ statements: [{ q: "DELETE FROM plays" }] }), "DELETE FROM plays");
  assert.equal(coreStatement({ statements: [TEL, { q: TEL }] }), null);
});

async function withProxy(fn, answer) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meter-70212-"));
  const fenceFile = path.join(dir, "FENCE_CORE");
  const logDir = path.join(dir, "log");
  const upstreamHits = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      upstreamHits.push({ url: req.url, body: Buffer.concat(chunks).toString("utf8"), headers: req.headers });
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
  const post = (urlPath, body, headers = {}) =>
    fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const logLines = async (count, ms = 3000) => {
    const t0 = Date.now();
    for (;;) {
      const files = fs.existsSync(logDir) ? fs.readdirSync(logDir) : [];
      const lines = files.flatMap((f) =>
        fs
          .readFileSync(path.join(logDir, f), "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => ({ file: f, ...JSON.parse(l) })),
      );
      if (lines.length >= count || Date.now() - t0 > ms) return lines;
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  try {
    await fn({ post, fenceFile, upstreamHits, logLines });
  } finally {
    // Wait for the proxy to exit: its query-log append (logLine) runs after the response and can
    // recreate a file in logDir while rmSync walks it (ENOTEMPTY under load, 70410-5 and 70414-7).
    const exited = child.exitCode === null && child.signalCode === null ? new Promise((r) => child.once("exit", r)) : null;
    child.kill();
    await exited;
    upstream.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const json = (obj, extra = {}) => (req, res) => {
  res.writeHead(200, { "content-type": "application/json", ...extra });
  res.end(JSON.stringify(obj));
};
const executeOk = (rr, rw = 0) => ({ type: "ok", response: { type: "execute", result: { rows_read: rr, rows_written: rw } } });
const exec = (sql) => ({ baton: null, requests: [{ type: "execute", stmt: { sql } }, { type: "close" }] });

test("proxy: a fenced request leaves a 503 line naming its statement, in the UTC day's file", async () => {
  // P21, P23
  await withProxy(
    async ({ post, fenceFile, logLines }) => {
      fs.writeFileSync(fenceFile, "");
      assert.equal((await post("/v2/pipeline", exec(CORE))).status, 503);
      const lines = await logLines(1);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].status, 503);
      assert.equal(lines[0].fenced.sql, CORE);
      assert.equal(lines[0].file, `${lines[0].ts.slice(0, 10)}.jsonl`);
    },
    json({ results: [] }),
  );
});

test("proxy: a /v3/pipeline execute is metered", async () => {
  // P12: libsql's HTTP client speaks hrana v3
  await withProxy(
    async ({ post, logLines }) => {
      await (await post("/v3/pipeline", exec(TEL))).json();
      const lines = await logLines(1);
      assert.equal(lines[0].meterError, undefined);
      assert.deepEqual(lines[0].stmts.map((s) => [s.sql, s.rr, s.rw]), [[TEL, 3, 1]]);
    },
    json({ baton: null, results: [executeOk(3, 1), { type: "ok", response: { type: "close" } }] }),
  );
});

test("proxy: a batch is metered per step, with its stored SQL", async () => {
  // P13
  const body = {
    baton: null,
    requests: [
      { type: "store_sql", sql_id: 1, sql: TEL },
      { type: "batch", batch: { steps: [{ stmt: { sql_id: 1 } }, { stmt: { sql: "SELECT * FROM api_log" } }] } },
      { type: "close" },
    ],
  };
  const answer = {
    baton: null,
    results: [
      { type: "ok", response: { type: "store_sql" } },
      { type: "ok", response: { type: "batch", result: { step_results: [{ rows_read: 3, rows_written: 1 }, { rows_read: 5, rows_written: 0 }] } } },
      { type: "ok", response: { type: "close" } },
    ],
  };
  await withProxy(
    async ({ post, logLines }) => {
      await (await post("/v2/pipeline", body)).json();
      const lines = await logLines(1);
      assert.deepEqual(lines[0].stmts.map((s) => [s.sql, s.rr, s.rw]), [[TEL, 3, 1], ["SELECT * FROM api_log", 5, 0]]);
    },
    json(answer),
  );
});

test("proxy: a /v3/cursor batch is metered from its step_end entries", async () => {
  // P14
  const body = { baton: null, batch: { steps: [{ stmt: { sql: TEL } }, { stmt: { sql: "SELECT * FROM api_log" } }] } };
  const ndjson =
    [
      { baton: null, base_url: null },
      { type: "step_begin", step: 0, cols: [] },
      { type: "step_end", affected_row_count: 1, last_insert_rowid: "1", rows_read: 4, rows_written: 1 },
      { type: "step_begin", step: 1, cols: [] },
      { type: "row", row: [] },
      { type: "step_end", affected_row_count: 0, last_insert_rowid: null, rows_read: 6, rows_written: 0 },
    ]
      .map((e) => JSON.stringify(e))
      .join("\n") + "\n";
  await withProxy(
    async ({ post, logLines }) => {
      await (await post("/v3/cursor", body)).text();
      const lines = await logLines(1);
      assert.equal(lines[0].meterError, undefined);
      assert.deepEqual(lines[0].stmts.map((s) => [s.sql, s.rr, s.rw]), [[TEL, 4, 1], ["SELECT * FROM api_log", 6, 0]]);
    },
    (req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(ndjson);
    },
  );
});

test("proxy: a gzip-encoded answer is metered (store-fetch asks for gzip)", async () => {
  // P15
  const answer = JSON.stringify({ baton: null, results: [executeOk(3)] });
  await withProxy(
    async ({ post, logLines }) => {
      const r = await post("/v2/pipeline", exec(TEL), { "accept-encoding": "gzip" });
      assert.equal((await r.json()).results.length, 1);
      const lines = await logLines(1);
      assert.equal(lines[0].meterError, undefined);
      assert.equal(lines[0].stmts[0].rr, 3);
    },
    (req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
      res.end(zlib.gzipSync(answer));
    },
  );
});

test("proxy: a 16 MB answer reaches the caller whole, three requests in a row", async () => {
  // P16: after a complete answer the proxy must not destroy the caller's socket
  const big = JSON.stringify({ baton: null, results: [executeOk(3)], pad: "x".repeat(16 * 1024 * 1024) });
  await withProxy(
    async ({ post, logLines }) => {
      for (let i = 0; i < 3; i++) {
        const r = await post("/v2/pipeline", exec(TEL));
        const text = await r.text();
        assert.equal(text.length, big.length, `request ${i}: ${text.length} of ${big.length} bytes`);
      }
      const lines = await logLines(3);
      assert.deepEqual(lines.map((l) => [l.bytes, l.meterError]), Array(3).fill([big.length, undefined]));
    },
    (req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(big);
    },
  );
});

test("proxy: sqld gets the request body byte for byte and the caller gets sqld's status", async () => {
  // P17, P18
  const body = JSON.stringify(exec(TEL));
  await withProxy(
    async ({ post, upstreamHits }) => {
      const r = await post("/v2/pipeline", body, { authorization: "Bearer t" });
      assert.equal(r.status, 400);
      assert.equal(await r.text(), "bad");
      assert.equal(upstreamHits.length, 1);
      assert.equal(upstreamHits[0].body, body);
      assert.equal(upstreamHits[0].url, "/v2/pipeline");
      assert.equal(upstreamHits[0].headers.authorization, "Bearer t");
    },
    (req, res) => {
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("bad");
    },
  );
});

test("proxy control: a plain /v2/pipeline execute passes back whole and is metered", async () => {
  // Green on every mutant above: v2, one execute, identity encoding, a small 200 answer, fence off.
  const answer = JSON.stringify({ baton: null, results: [executeOk(3, 1), { type: "ok", response: { type: "close" } }] });
  await withProxy(
    async ({ post, logLines }) => {
      assert.equal(coreStatement(exec(CORE)), CORE);
      assert.equal(coreStatement(exec(TEL)), null);
      const r = await post("/v2/pipeline", exec(TEL));
      assert.equal(r.status, 200);
      assert.equal(await r.text(), answer);
      const lines = await logLines(1);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].meterError, undefined);
      assert.deepEqual(lines[0].stmts.map((s) => [s.sql, s.rr, s.rw]), [[TEL, 3, 1]]);
    },
    (req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(answer);
    },
  );
});
