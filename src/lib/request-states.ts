// The join request's states and the approver's moves between them (lane 71775's binding interface,
// Dec 19): a friend asks at /join (`pending`); Rem answers the approver's e-mail "ok" (`rem_ok`) or
// "no" (`rejected`); the Zenbook's approver adds the address in Spotify's User Management
// (`allowlisted`), or the dashboard stops it (`allowlist_blocked`: a login, captcha, verification
// or a full list, which Rem clears by hand); then the approval provisions the friend's database and
// /join shows Connect (`approved`). The claim at the friend's first sign-in moves it to `claimed`
// (app-db.ts claimInvite), outside the approver's reach.
//
// Data only and no imports, so a test reads the whole table. A move is legal only from the states
// listed for its action; the same action on a request already in its target state is a repeat,
// answered with the state unchanged, so a pass that crashed after its POST can run again.

export const REQUEST_STATES = [
  "pending",
  "rem_ok",
  "allowlisted",
  "approved",
  "claimed",
  "rejected",
  "allowlist_blocked",
] as const;
export type RequestStatus = (typeof REQUEST_STATES)[number];

export const REQUEST_ACTIONS = ["rem_ok", "reject", "allowlisted", "approve", "allowlist_blocked"] as const;
export type RequestAction = (typeof REQUEST_ACTIONS)[number];

export const TRANSITIONS: Readonly<Record<RequestAction, { from: readonly RequestStatus[]; to: RequestStatus }>> = {
  rem_ok: { from: ["pending"], to: "rem_ok" },
  // Rem's "no", or his call on a request the dashboard blocked. Not once the address is on
  // Spotify's list: that request is withdrawn as an invite is (invite.mjs --revoke).
  reject: { from: ["pending", "rem_ok", "allowlist_blocked"], to: "rejected" },
  // From a block too: the approver's retry, or Rem's own add in the dashboard, got it on the list.
  allowlisted: { from: ["rem_ok", "allowlist_blocked"], to: "allowlisted" },
  allowlist_blocked: { from: ["rem_ok"], to: "allowlist_blocked" },
  approve: { from: ["allowlisted"], to: "approved" },
};

/** Rem's own decisions (lane 71796, A2): made on /admin/requests behind his session, and over the
 *  approver's secret only while APPROVAL_CHANNEL is `email` (signup-mode.ts). */
export const REM_ACTIONS: readonly RequestAction[] = ["rem_ok", "reject"];

/** What the approver's secret may list: requests Rem has already approved. A waiting stranger's
 *  name and e-mail (pending) stay off it unless the e-mail channel needs them. */
export const APPROVER_LISTS: readonly RequestStatus[] = ["rem_ok", "allowlisted", "allowlist_blocked"];

/** Still open, from the friend's side: one per address, and /join shows them as waiting. */
export const OPEN_WAITING: readonly RequestStatus[] = ["pending", "rem_ok", "allowlisted", "allowlist_blocked"];

export const isRequestState = (s: unknown): s is RequestStatus =>
  typeof s === "string" && (REQUEST_STATES as readonly string[]).includes(s);

export const isRequestAction = (a: unknown): a is RequestAction =>
  typeof a === "string" && (REQUEST_ACTIONS as readonly string[]).includes(a);

export type Move = { kind: "move"; from: RequestStatus; to: RequestStatus } | { kind: "repeat"; to: RequestStatus } | { kind: "illegal" };

/** What `action` does to a request in `current`: a move, a repeat (already there), or illegal. */
export function nextRequestState(current: RequestStatus, action: RequestAction): Move {
  const t = TRANSITIONS[action];
  if (current === t.to) return { kind: "repeat", to: t.to };
  return t.from.includes(current) ? { kind: "move", from: current, to: t.to } : { kind: "illegal" };
}
