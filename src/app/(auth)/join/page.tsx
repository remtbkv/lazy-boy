import { cookies } from "next/headers";
import { requestState, seatsHeld, type RequestState } from "@/lib/app-db";
import { signupsMode } from "@/lib/identity";
import { isDecoyRequestCookie, REQUEST_COOKIE, verifyRequestCookie } from "@/lib/request-cookie";
import { JoinView } from "./join-view";

export const dynamic = "force-dynamic";

// /join: a friend's first visit (RULINGS Oct 15 12:46 PM; PLAN.md §12.1, §12.6). No session.
// With a request cookie it shows where that request stands, and only that; without one, what a
// friend gets and the request form. The approved screen also names the address the request asked
// with (lane 71733). The waiting screen does not: a decoy (71724 F3) has no address, so a line only
// real requests showed would tell a stranger that an address had asked before.
async function cookieRequest(): Promise<{ state: RequestState; email?: string }> {
  const value = (await cookies()).get(REQUEST_COOKIE)?.value;
  const rid = verifyRequestCookie(value, Date.now());
  if (!rid) return { state: null };
  // A decoy (the form's answer to an address already asked for, 71724 F3) shows as a new request
  // shows. Its id is read like any other, so the page costs the same either way.
  const request = await requestState(rid).catch(() => null);
  if (value && isDecoyRequestCookie(value)) return { state: "pending" };
  if (!request) return { state: null };
  return request.state === "approved" ? request : { state: request.state };
}

export default async function JoinPage({ searchParams }: { searchParams: Promise<{ error?: string | string[] }> }) {
  const { error } = await searchParams;
  // SIGNUPS=owner: the door is shut, so the form is not offered at all (the POST refuses too), and
  // neither is a request cookie's state: no Connect button for an approved request whose sign-in the
  // claim would refuse, and no read of the app database (PHASE4A.md §2 item 1; 71724 F4).
  const closed = signupsMode() !== "invite";
  const request: { state: RequestState; email?: string } = closed ? { state: null } : await cookieRequest();
  const state = request.state;
  // The counter beside the form; a store error just leaves it out.
  const held = !closed && state === null ? await seatsHeld().catch(() => null) : null;
  return (
    <JoinView
      state={state}
      email={request.email}
      closed={closed}
      held={held}
      error={Array.isArray(error) ? error[0] : error}
    />
  );
}
