// Lane 71775: the join request's state machine (src/lib/request-states.ts), as the binding interface
// of Dec 19 names it: pending -> rem_ok -> allowlisted -> approved; rejected; allowlist_blocked.
// Every (state, action) pair is pinned here, so each illegal move is listed by name and a new one
// fails until a reviewer adds it.
import { describe, expect, it } from "vitest";
import {
  nextRequestState,
  OPEN_WAITING,
  REQUEST_ACTIONS,
  REQUEST_STATES,
  type RequestAction,
  type RequestStatus,
} from "@/lib/request-states";

// The legal moves, from -> to, by action. Everything else is illegal or a repeat.
const LEGAL: Record<RequestAction, Partial<Record<RequestStatus, RequestStatus>>> = {
  rem_ok: { pending: "rem_ok" },
  reject: { pending: "rejected", rem_ok: "rejected", allowlist_blocked: "rejected" },
  allowlisted: { rem_ok: "allowlisted", allowlist_blocked: "allowlisted" },
  allowlist_blocked: { rem_ok: "allowlist_blocked" },
  approve: { allowlisted: "approved" },
};
const TARGET: Record<RequestAction, RequestStatus> = {
  rem_ok: "rem_ok",
  reject: "rejected",
  allowlisted: "allowlisted",
  allowlist_blocked: "allowlist_blocked",
  approve: "approved",
};

const ILLEGAL = [
  "pending --allowlisted",
  "pending --allowlist_blocked",
  "pending --approve",
  "rem_ok --approve",
  "allowlisted --rem_ok",
  "allowlisted --reject",
  "allowlisted --allowlist_blocked",
  "approved --rem_ok",
  "approved --reject",
  "approved --allowlisted",
  "approved --allowlist_blocked",
  "claimed --rem_ok",
  "claimed --reject",
  "claimed --allowlisted",
  "claimed --allowlist_blocked",
  "claimed --approve",
  "rejected --rem_ok",
  "rejected --allowlisted",
  "rejected --allowlist_blocked",
  "rejected --approve",
  "allowlist_blocked --rem_ok",
  "allowlist_blocked --approve",
];

describe("lane 71775: the request state machine", () => {
  it("names the seven states and five actions of the interface", () => {
    expect([...REQUEST_STATES].sort()).toEqual(
      ["allowlist_blocked", "allowlisted", "approved", "claimed", "pending", "rejected", "rem_ok"].sort(),
    );
    expect([...REQUEST_ACTIONS].sort()).toEqual(["allowlist_blocked", "allowlisted", "approve", "reject", "rem_ok"].sort());
  });

  it("each legal move goes where the interface says", () => {
    for (const a of REQUEST_ACTIONS) {
      for (const [from, to] of Object.entries(LEGAL[a])) {
        expect(nextRequestState(from as RequestStatus, a), `${from} --${a}`).toEqual({ kind: "move", from, to });
      }
    }
  });

  it("an action on a request already in its target state is a repeat, not a move", () => {
    for (const a of REQUEST_ACTIONS) expect(nextRequestState(TARGET[a], a), a).toEqual({ kind: "repeat", to: TARGET[a] });
  });

  it("every other pair is illegal, and the list of them is exactly this one", () => {
    const illegal: string[] = [];
    for (const s of REQUEST_STATES) {
      for (const a of REQUEST_ACTIONS) {
        const m = nextRequestState(s, a);
        if (m.kind === "illegal") illegal.push(`${s} --${a}`);
        else if (m.kind === "move") expect(LEGAL[a][s], `${s} --${a}`).toBe(m.to);
        else expect(TARGET[a], `${s} --${a}`).toBe(s);
      }
    }
    expect(illegal.sort()).toEqual([...ILLEGAL].sort());
  });

  it("nothing moves a claimed or approved request backwards, and approve needs the allowlist first", () => {
    for (const a of REQUEST_ACTIONS) {
      if (a !== "approve") expect(nextRequestState("approved", a).kind).toBe("illegal");
      expect(nextRequestState("claimed", a).kind).toBe("illegal");
    }
    for (const s of REQUEST_STATES) {
      if (s !== "allowlisted" && s !== "approved") expect(nextRequestState(s, "approve").kind, s).toBe("illegal");
    }
  });

  it("the states /join shows as waiting are the open ones before the approval", () => {
    expect([...OPEN_WAITING].sort()).toEqual(["allowlist_blocked", "allowlisted", "pending", "rem_ok"].sort());
  });
});
