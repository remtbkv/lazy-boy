// The approver's moves (lane 71775): `POST /api/admin/requests/<id>` with `{action, note?}` moves one
// join request along request-states.ts and answers `{id, state, changed}`; 409 for a move its state
// does not allow (or `error: "full"` when an approval finds every place held), 404 for no such
// request, 400 for a malformed call. Holder of APPROVER_SECRET only (approver-auth.ts: 503 unset,
// 401 wrong). The answer names only the request's id and state: no users, token or listening row.
// `approve` provisions the friend's database (approve-request.ts), hence the longer limit.
import { moveRequest, type RequestMove } from "@/lib/app-db";
import { approverRefusal } from "@/lib/approver-auth";
import { approveRequest } from "@/lib/approve-request";
import { REM_ACTIONS, isRequestAction } from "@/lib/request-states";
import { approvalChannel } from "@/lib/signup-mode";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const NO_STORE = { "cache-control": "no-store" };
const MAX_BODY = 4_096;
const ID_RE = /^[a-z2-7]{12}$/;

const reply = (status: number, body: unknown) => Response.json(body, { status, headers: NO_STORE });

// A note is the approver's own words (what blocked the dashboard); it reaches the function log
// only, printable and short.
const shortNote = (n: unknown) =>
  typeof n === "string" ? n.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ").slice(0, 200) : "";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const refused = approverRefusal(req);
  if (refused) return refused;
  const { id } = await params;
  if (!ID_RE.test(id)) return reply(400, { error: "not a request id" });
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY) return reply(400, { error: "body too large" });
  const text = await req.text();
  if (text.length > MAX_BODY) return reply(400, { error: "body too large" });
  let body: { action?: unknown; note?: unknown };
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    return reply(400, { error: "body must be JSON" });
  }
  const action = body?.action;
  if (!isRequestAction(action)) return reply(400, { error: "unknown action" });
  // Lane 71796 (A2): approving or declining a stranger is Rem's, on /admin/requests behind his
  // session; the secret finishes only what he approved, unless his decision travels by e-mail.
  if (REM_ACTIONS.includes(action) && approvalChannel() !== "email") return reply(403, { error: "Rem decides on /admin/requests" });

  let m: RequestMove;
  try {
    m = action === "approve" ? await approveRequest(id, Date.now()) : await moveRequest(id, action, Date.now());
  } catch (e) {
    console.error(`[approver] ${action} on ${id} failed: ${String(e)}`);
    return reply(500, { error: "the move failed; retry" });
  }
  const note = shortNote(body.note);
  if (m.kind === "moved") console.info(`[approver] ${id} -> ${m.state}${note ? `: ${note}` : ""}`);
  if (m.kind === "missing") return reply(404, { error: "no such request" });
  if (m.kind === "illegal") return reply(409, { error: "illegal transition", id, state: m.state, action });
  if (m.kind === "full") return reply(409, { error: "full", id, state: m.state, action });
  return reply(200, { id, state: m.state, changed: m.kind === "moved" });
}
