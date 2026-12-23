// Lane 71547 (finding 70167-1): the meter's core fence and its counters read only JSON hrana
// bodies (ops/zenbook-meter/meter-proxy.mjs, fenced() and the /v[23]/(pipeline|cursor) parse). The
// store client this repo ships never speaks protobuf: @libsql/client 0.17.3 opens hrana-client
// 0.10.0's HTTP client with no protocolVersion, so it takes the v2 JSON endpoint and never sends
// the `GET v3-protobuf` probe, even to a server that would answer it ok. If a client upgrade
// starts probing, the first test fails: the meter then needs a protobuf parse before the upgrade
// ships (decided by lane 71590, DECIDED.md Q for 70167-1). The control shows the stub would see
// a probe. Loopback only: a stub server stands in for sqld.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createClient } from "@libsql/client";
import { openHttp } from "@libsql/hrana-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeStoreFetch } from "@/lib/store-fetch";
import { coreStatement } from "../ops/zenbook-meter/meter-proxy.mjs";

const CORE = "SELECT value FROM meta WHERE key = 'k'";
type Hit = { method: string; url: string; type: string; body: string };
const hits: Hit[] = [];
let server: http.Server;
let base = "";

// A sqld that can answer protobuf: ok to GET /v3-protobuf, and a JSON hrana answer to /v2/pipeline.
beforeAll(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      hits.push({ method: req.method ?? "", url: req.url ?? "", type: String(req.headers["content-type"] ?? ""), body });
      if (req.method === "GET") {
        res.writeHead(200);
        res.end();
        return;
      }
      if (req.url === "/v2/pipeline") {
        const reqs = (JSON.parse(body).requests ?? []) as { type: string }[];
        const result = { cols: [{ name: "value", decltype: "TEXT" }], rows: [[{ type: "text", value: "v" }]], affected_row_count: 0, last_insert_rowid: null };
        const results = reqs.map((r) => ({ type: "ok", response: r.type === "execute" ? { type: "execute", result } : { type: r.type } }));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ baton: null, base_url: null, results }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe("lane 71547: the store client speaks JSON v2, the body the fence reads", () => {
  it("createClient as db.ts builds it sends no v3-protobuf probe and a JSON /v2/pipeline the fence reads", async () => {
    hits.length = 0;
    const telemetryFetch = makeStoreFetch(fetch, { attempts: 1, attemptTimeoutMs: 4_000 });
    const c = createClient({ url: base, intMode: "number", fetch: telemetryFetch });
    const rs = await c.execute(CORE);
    c.close();
    expect(rs.rows[0]?.value).toBe("v");
    expect(hits.filter((h) => h.url.includes("protobuf"))).toEqual([]);
    const posts = hits.filter((h) => h.method === "POST");
    expect(posts.map((h) => h.url)).toEqual(["/v2/pipeline"]);
    expect(posts[0].type).toMatch(/json/);
    expect(coreStatement(JSON.parse(posts[0].body))).toBe(CORE);
  });

  it("control: a hrana client opened at protocol version 3 probes the same server", async () => {
    hits.length = 0;
    const client = openHttp(base, undefined, fetch, undefined, 3);
    await client.getVersion();
    client.close();
    expect(hits.map((h) => `${h.method} ${h.url}`)).toEqual(["GET /v3-protobuf"]);
  });
});
