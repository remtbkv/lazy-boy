// The approver's list (lane 71775): `GET /api/admin/requests?state=<s>` answers the join requests in
// one state as `[{id, name, email, createdAt, state}]`, oldest first, to the holder of
// APPROVER_SECRET (approver-auth.ts: 503 unset, 401 wrong). The request rows' own columns and
// nothing else: no users, token, event or listening row is read. No session; a cookie opens nothing.
import { listRequests } from "@/lib/app-db";
import { approverRefusal } from "@/lib/approver-auth";
import { APPROVER_LISTS, isRequestState } from "@/lib/request-states";
import { approvalChannel } from "@/lib/signup-mode";

export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "no-store" };

export async function GET(req: Request) {
  const refused = approverRefusal(req);
  if (refused) return refused;
  const state = new URL(req.url).searchParams.get("state");
  if (!isRequestState(state)) return Response.json({ error: "state must be one of the request states" }, { status: 400, headers: NO_STORE });
  // Lane 71796 (A2): the secret lists only requests Rem has approved, unless his decision travels
  // by e-mail, where the approver mails him the pending ones.
  if (approvalChannel() !== "email" && !APPROVER_LISTS.includes(state)) {
    return Response.json({ error: "Rem decides on /admin/requests" }, { status: 403, headers: NO_STORE });
  }
  try {
    return Response.json(await listRequests(state), { headers: NO_STORE });
  } catch (e) {
    console.error(`[approver] list ${state} failed: ${String(e)}`);
    return Response.json({ error: "unavailable" }, { status: 503, headers: NO_STORE });
  }
}
