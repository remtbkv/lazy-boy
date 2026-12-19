// A stand-in for the app's admin API (lane 71775's BINDING INTERFACE), served over real HTTP on
// 127.0.0.1 so the approver's fetch path runs as in production. Requests live in memory.
//
//   GET  /api/admin/requests?state=<s>  -> [{id, name, email, createdAt, state}]; 400 for a state
//                                          the app does not have
//   POST /api/admin/requests/<id>       body {action, note?} -> {id, state, changed}; the same
//                                          action on a request already in its target state is a
//                                          repeat (200, changed false); 409 on an illegal move, and
//                                          409 {error: "full"} for an approve with every seat held
//   both need x-approver-secret; no secret configured -> 503, a wrong one -> 401
//
// STATES and TRANSITIONS copy src/lib/request-states.ts (lane 71775), which is the truth.

import http from "node:http";

export const STATES = ["pending", "rem_ok", "allowlisted", "approved", "claimed", "rejected", "allowlist_blocked"];

export const TRANSITIONS = {
  rem_ok: { from: ["pending"], to: "rem_ok" },
  reject: { from: ["pending", "rem_ok", "allowlist_blocked"], to: "rejected" },
  allowlisted: { from: ["rem_ok", "allowlist_blocked"], to: "allowlisted" },
  allowlist_blocked: { from: ["rem_ok"], to: "allowlist_blocked" },
  approve: { from: ["allowlisted"], to: "approved" },
};

// opts.requests: [{id, name, email, state, createdAt?}]; opts.secret (null = unset, 503);
// opts.revoked: true to answer state=revoked (rows with state "revoked"), a state the app may add;
// opts.seatsFull: approve answers 409 full; opts.hook(call) runs before each call is served and
// may throw to make the server answer 500.
// opts.channel (lane 71796): "push" answers as the app does by default (A2): 403 for a GET of a state
// Rem has not approved and for a POST of rem_ok or reject; "email" (the default here) as before.
export async function startFakeApi({ requests = [], secret = "fake-secret", revoked = false, seatsFull = false, hook, channel = "email" } = {}) {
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
        if (channel === "push" && !["rem_ok", "allowlisted", "allowlist_blocked", "revoked"].includes(state)) return send(403, { error: "Rem decides on /admin/requests" });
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
        if (channel === "push" && (body.action === "rem_ok" || body.action === "reject")) return send(403, { error: "Rem decides on /admin/requests" });
        if (row.state === t.to) return send(200, { id: row.id, state: row.state, changed: false });
        if (!t.from.includes(row.state)) return send(409, { error: "illegal transition", id: row.id, state: row.state, action: body.action });
        if (body.action === "approve" && api.seatsFull) return send(409, { error: "full", id: row.id, state: row.state, action: body.action });
        row.state = t.to;
        if (body.note) row.note = body.note;
        return send(200, { id: row.id, state: row.state, changed: true });
      }
      return send(404, { error: "not found" });
    } catch (e) {
      return send(500, { error: String(e?.message ?? e) });
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const api = {
    url: `http://127.0.0.1:${port}`,
    secret,
    seatsFull,
    rows,
    calls,
    stateOf: (id) => rows.get(String(id))?.state,
    posts: () => calls.filter((c) => c.method === "POST").map((c) => `${c.path.split("/").pop()}:${c.body.action}`),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
  return api;
}
