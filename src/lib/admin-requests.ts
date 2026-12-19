// Rem's decisions on the friends' join requests (lane 71796, lane 71780's section 7, A1), made on
// /admin/requests behind his own session. Three buttons, each one call here, each move through
// request-states.ts's table:
//
//   Approve   pending -> rem_ok. Robot mode only: the Zenbook's approver adds the address in
//             Spotify's User Management, then the approval provisions the friend.
//   Added     Rem put the address in User Management himself (manual mode, or the robot's
//             fallback when the dashboard blocked it): whatever is left of
//             pending -> rem_ok -> allowlisted -> approved, the approval provisioning the friend
//             as approve-request.ts does. Re-runnable: a step already taken is a repeat.
//   Decline   pending, rem_ok or allowlist_blocked -> rejected.
import "server-only";
import { randomBytes } from "node:crypto";
import { moveRequest, readApproval, setJoinHash, type RequestMove } from "@/lib/app-db";
import { approveRequest } from "@/lib/approve-request";
import { joinTokenHash } from "@/lib/request-cookie";
import { isRequestState, type RequestStatus } from "@/lib/request-states";
import { allowlistMode, type AllowlistMode } from "@/lib/signup-mode";

export const ADMIN_DECISIONS = ["approve", "added", "decline"] as const;
export type AdminDecision = (typeof ADMIN_DECISIONS)[number];

export const isAdminDecision = (d: unknown): d is AdminDecision =>
  typeof d === "string" && (ADMIN_DECISIONS as readonly string[]).includes(d);

/** The states /admin/requests lists: every request still open, and approved ones until their first
 *  sign-in (for the join link, A6). */
export const ADMIN_SHOWN: readonly RequestStatus[] = ["pending", "rem_ok", "allowlist_blocked", "allowlisted", "approved"];

/** The buttons a request in `state` offers under `mode`. */
export function decisionsFor(state: RequestStatus, mode: AllowlistMode): AdminDecision[] {
  switch (state) {
    case "pending":
      return mode === "robot" ? ["approve", "added", "decline"] : ["added", "decline"];
    case "rem_ok":
    case "allowlist_blocked":
      return ["added", "decline"];
    case "allowlisted":
      return ["added"];
    default:
      return [];
  }
}

/** A join link for an approved request (lane 71796, A6), for a friend connecting on another device
 *  than the one that asked: `/api/join/link?t=<token>`, as `invite.mjs --approve` prints it. Each
 *  call mints a new token and only its hash is stored, so the earlier link stops working. Null
 *  when the request is not approved and unclaimed under 14 days. */
export async function mintJoinLink(id: string, now: number): Promise<string | null> {
  const token = randomBytes(32).toString("base64url");
  return (await setJoinHash(id, joinTokenHash(token), now)) ? `/api/join/link?t=${token}` : null;
}

export async function decideRequest(id: string, decision: AdminDecision, now: number, mode: AllowlistMode = allowlistMode()): Promise<RequestMove> {
  if (decision === "approve" && mode !== "robot") return { kind: "illegal", state: "approve needs ALLOWLIST_MODE robot" };
  if (decision === "approve") return moveRequest(id, "rem_ok", now);
  if (decision === "decline") return moveRequest(id, "reject", now);
  // Added: walk what is left of the path, one compare-and-set per step.
  for (let step = 0; step < 4; step++) {
    const row = await readApproval(id);
    if (!row) return { kind: "missing" };
    if (!isRequestState(row.status)) return { kind: "illegal", state: row.status };
    if (row.status === "pending") {
      const m = await moveRequest(id, "rem_ok", now);
      if (m.kind !== "moved" && m.kind !== "repeat") return m;
    } else if (row.status === "rem_ok" || row.status === "allowlist_blocked") {
      const m = await moveRequest(id, "allowlisted", now);
      if (m.kind !== "moved" && m.kind !== "repeat") return m;
    } else if (row.status === "allowlisted") {
      return approveRequest(id, now);
    } else if (row.status === "approved") {
      return { kind: "repeat", state: "approved" };
    } else {
      return { kind: "illegal", state: row.status };
    }
  }
  throw new Error(`request ${id} kept changing under Added`);
}
