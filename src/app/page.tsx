import { redirect } from "next/navigation";
import { signupsMode } from "@/lib/identity";
import { homeScreen, readPendingRequest, readRequestCookie } from "@/lib/pending-request";
import { requireUser, RetryableAuthError } from "@/lib/require-user";
import { isSignupError } from "@/lib/signup-copy";
import { SignupScreen } from "./signup-screens";

export const dynamic = "force-dynamic";

// "/": on to /home, as before, for every browser but one waiting to be let in (lane 72094,
// lib/pending-request.ts): one that holds a request cookie, or that Spotify just refused
// (?from=spotify) or whose request form was refused (?error=). That browser gets its sign-up
// screen, after the session gate, and the only read is the request its own signed cookie names.
export default async function Root({
  searchParams,
}: {
  searchParams: Promise<{ from?: string | string[]; error?: string | string[] }>;
}) {
  const q = await searchParams;
  const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const open = signupsMode() === "invite";
  const { value, rid } = await readRequestCookie();
  const fromSpotify = open && first(q.from) === "spotify";
  const code = first(q.error);
  const error = open && isSignupError(code) ? code : null;
  if (!rid && !fromSpotify && !error) redirect("/home");

  // The gate before the read: a live session goes on to Home, a dead grant to /reconnect.
  const g = await requireUser();
  if (g.kind === "allowed") redirect("/home");
  if (g.kind === "unavailable") throw new RetryableAuthError();
  if (g.deadGrant) redirect("/reconnect");

  const screen = homeScreen({ request: rid ? await readPendingRequest(rid, value!) : null, fromSpotify, error });
  if (screen.kind === "redirect") redirect(screen.to);
  return <SignupScreen screen={screen} />;
}
