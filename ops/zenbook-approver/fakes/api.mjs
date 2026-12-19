// A stand-in for the app's admin API (lane 71775's BINDING INTERFACE), served over real HTTP on
// 127.0.0.1 so the approver's fetch path runs as in production. Requests live in memory.
//
//   GET  /api/admin/requests?state=<s>  -> [{id, name, email, createdAt, state}]
//   POST /api/admin/requests/<id>       body {action, note?} -> {state}; 409 on an illegal move
//   both need x-approver-secret; no secret configured -> 503, a wrong one -> 401
//
// The transition table is this side's reading of the interface; lane 71775's route is the truth.

import http from "node:http";

export const STATES = ["pending", "rem_ok", "allowlisted", "approved", "rejected", "allowlist_blocked"];

export const TRANSITIONS = {
  rem_ok: { from: ["pending"], to: "rem_ok" },
  reject: { from: ["pending"], to: "rejected" },
  allowlisted: { from: ["rem_ok", "allowlist_blocked"], to: "allowlisted" },
  approve: { from: ["allowlisted"], to: "approved" },
  allowlist_blocked: { from: ["rem_ok", "allowlist_blocked"], to: "allowlist_blocked" },
};

// opts.requests: [{id, name, email, state, createdAt?}]; opts.secret (null = unset, 503);
// opts.revoked: true to answer state=revoked (rows with state "revoked"); opts.hook(call) runs
// before each call is served and may throw to make the server answer 500.
export async function startFakeApi({ requests = [], secret = "fake-secret", revoked = false, hook } = {}) {
  const rows = new Map(
    requests.map((r) => [String(r.id), { createdAt: "2026-12-19T00:00:00.000Z", ...r, id: r.id }]),
  );
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(body === undefined ? "" : JSON.stringify(body));
    };
    try {
      if (!secret) return send(503, { error: "approver not configured" });
      if (req.headers["x-approver-secret"] !== secret) return send(401, { error: "unauthorized" });
      const url = new URL(req.url, "http://fake");
      let body = null;
      if (req.method === "POST") {
        let text = "";
        for await (const chunk of req) text += chunk;
        body = text ? JSON.parse(text) : {};
      }
      const call = { method: req.method, path: url.pathname, state: url.searchParams.get("state"), body };
      calls.push(call);
      if (hook) await hook(call);
      if (req.method === "GET" && url.pathname === "/api/admin/requests") {
        const state = url.searchParams.get("state");
        const known = STATES.includes(state) || (revoked && state === "revoked");
        if (!known) return send(400, { error: "unknown state" });
        return send(
          200,
          [...rows.values()]
            .filter((r) => r.state === state)
            .map(({ id, name, email, createdAt, state: s }) => ({ id, name, email, createdAt, state: s })),
        );
      }
      const m = /^\/api\/admin\/requests\/([^/]+)$/.exec(url.pathname);
      if (req.method === "POST" && m) {
        const row = rows.get(decodeURIComponent(m[1]));
        if (!row) return send(404, { error: "no such request" });
        const t = TRANSITIONS[body?.action];
        if (!t) return send(400, { error: "unknown action" });
        if (!t.from.includes(row.state)) return send(409, { error: `cannot ${body.action} from ${row.state}`, state: row.state });
        row.state = t.to;
        if (body.note) row.note = body.note;
        return send(200, { state: row.state });
      }
      return send(404, { error: "not found" });
    } catch (e) {
      return send(500, { error: String(e?.message ?? e) });
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    secret,
    rows,
    calls,
    stateOf: (id) => rows.get(String(id))?.state,
    posts: () => calls.filter((c) => c.method === "POST").map((c) => `${c.path.split("/").pop()}:${c.body.action}`),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
