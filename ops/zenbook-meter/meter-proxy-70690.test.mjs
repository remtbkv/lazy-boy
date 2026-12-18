// Lane 70690's hand-mutant gaps in meter-proxy.mjs (since lane 70212's pass): the list scan's
// stops and starts that no test pins, and the statement index a pipeline's later execute is
// metered with. Run: node --test ops/zenbook-meter/meter-proxy-70690.test.mjs. Loopback only:
// the proxy runs in front of a stub upstream, its fence file and log dir in a temp dir.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { namesCoreTable } from "./meter-proxy.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const TEL = "INSERT INTO api_log (ts) VALUES (?)";
const TEL2 = "SELECT count(*) FROM client_metrics";

test("classifier: a JOIN list, a parenthesized name after a list comma, an ON column named like a keyword", () => {
  for (const s of [
    // M09: a comma in a JOIN list (meter-proxy.mjs:43 "after a comma in a FROM or JOIN list")
    "SELECT * FROM api_log JOIN client_metrics, plays",
    // M10: opening parentheses after the comma
    "SELECT * FROM api_log, (plays)",
    // M11: ON followed by a column that only starts with DELETE or UPDATE starts a list
    "SELECT * FROM api_log JOIN client_metrics ON deleted = 1, plays",
    "SELECT * FROM api_log JOIN client_metrics ON updates = 1, plays",
  ]) assert.equal(namesCoreTable(s), "plays", `should fence: ${s}`);
});

test("classifier: the list scan stops at RETURNING and at a parenthesis (meter-proxy.mjs:52-53)", () => {
  for (const s of [
    // M08: a RETURNING column list is not a FROM list
    "DELETE FROM api_log RETURNING ts, meta",
    // M07: a comma inside a function call after a join's ON is not a FROM list's
    "SELECT * FROM api_log JOIN client_metrics c ON coalesce(c.ts, meta) = 1",
  ]) assert.equal(namesCoreTable(s), null, `should pass: ${s}`);
});

test("classifier control: the same statements with a core table where the scan does reach", () => {
  assert.equal(namesCoreTable("DELETE FROM api_log, plays RETURNING ts"), "plays");
  assert.equal(namesCoreTable("SELECT * FROM api_log JOIN client_metrics c ON c.ts = 1, plays"), "plays");
});

async function withProxy(fn, answer, { deadUpstream = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meter-70690-"));
  const logDir = path.join(dir, "log");
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => answer(req, res));
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  const uport = upstream.address().port;
  if (deadUpstream) await new Promise((r) => upstream.close(r));
  const child = spawn(process.execPath, [path.join(here, "meter-proxy.mjs")], {
    env: {
      ...process.env,
      LISTEN: "127.0.0.1:0",
      UPSTREAM: `127.0.0.1:${uport}`,
      LOG_DIR: logDir,
      FENCE_FILE: path.join(dir, "FENCE_CORE"),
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
  const post = (urlPath, body) =>
    fetch(`http://127.0.0.1:${port}${urlPath}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const logLines = async (count, ms = 3000) => {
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
    await fn({ post, logLines });
  } finally {
    const exited = child.exitCode === null && child.signalCode === null ? new Promise((r) => child.once("exit", r)) : null;
    child.kill();
    await exited;
    if (!deadUpstream) upstream.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const json = (obj) => (req, res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
};
const executeOk = (rr, rw = 0) => ({ type: "ok", response: { type: "execute", result: { rows_read: rr, rows_written: rw } } });
const close = { type: "ok", response: { type: "close" } };

test("proxy: an execute after a batch in one pipeline is metered with its own SQL", async () => {
  // M12 (meter-proxy.mjs:197 si += steps.length)
  const body = {
    baton: null,
    requests: [
      { type: "batch", batch: { steps: [{ stmt: { sql: TEL } }, { stmt: { sql: "SELECT * FROM api_log" } }] } },
      { type: "execute", stmt: { sql: TEL2 } },
      { type: "close" },
    ],
  };
  const answer = {
    baton: null,
    results: [
      { type: "ok", response: { type: "batch", result: { step_results: [{ rows_read: 1, rows_written: 1 }, { rows_read: 2 }] } } },
      executeOk(7),
      close,
    ],
  };
  await withProxy(async ({ post, logLines }) => {
    await (await post("/v2/pipeline", body)).json();
    const lines = await logLines(1);
    assert.deepEqual(lines[0].stmts.map((s) => [s.sql, s.rr]), [[TEL, 1], ["SELECT * FROM api_log", 2], [TEL2, 7]]);
  }, json(answer));
});

test("proxy: an execute after a sequence in one pipeline is metered with its own SQL", async () => {
  // M13 (meter-proxy.mjs:199, the other request types' si++)
  const body = {
    baton: null,
    requests: [{ type: "sequence", sql: "CREATE TABLE IF NOT EXISTS api_log (ts TEXT);" }, { type: "execute", stmt: { sql: TEL2 } }, { type: "close" }],
  };
  const answer = { baton: null, results: [{ type: "ok", response: { type: "sequence" } }, executeOk(4), close] };
  await withProxy(async ({ post, logLines }) => {
    await (await post("/v2/pipeline", body)).json();
    const lines = await logLines(1);
    assert.deepEqual(lines[0].stmts.map((s) => [s.sql, s.rr]), [[TEL2, 4]]);
  }, json(answer));
});

test("proxy: an unreachable sqld answers 502 and leaves one query-log line with a meterError", async () => {
  // M14 (meter-proxy.mjs:302; the comment at :246-247 "One query-log line per request, however it ends: ... or no response at all")
  await withProxy(
    async ({ post, logLines }) => {
      const r = await post("/v2/pipeline", { baton: null, requests: [{ type: "execute", stmt: { sql: TEL } }] });
      assert.equal(r.status, 502);
      await r.text();
      const lines = await logLines(1);
      assert.equal(lines.length, 1);
      assert.equal(lines[0].status, 502);
      assert.match(lines[0].meterError, /ECONNREFUSED/);
    },
    json({}),
    { deadUpstream: true },
  );
});
