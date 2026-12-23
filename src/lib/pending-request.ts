// "/" for a browser waiting to be let in (lane 72094; Rem, Dec 21, 12:32 AM). Spotify answers /v1/me
// with a 403 for an account off the app's allowlist, so that sign-in learns no id, name or e-mail
// (userinfo.ts) and no request can be filed from the Connect click alone: signInDecision sends it to
// SPOTIFY_REFUSED_HOME, where the browser either files a request (screen 3, the form) or, holding the
// signed request cookie the form left, sees where its request stands. While it waits, every app page
// sends it back to "/" instead of /login (signedOutHome, require-user.ts). Under SIGNUPS=owner none
// of this applies: no cookie counts, "/" sends everyone on to /home and the pages to /login, as before.
//
// Nothing here creates a session or a uid. The only read is requestState(), of the one request the
// browser's own signed cookie names (request-cookie.ts), after the page's session gate.
import { cookies } from "next/headers";
import { requestState, type RequestState } from "@/lib/app-db";
import { signupsMode } from "@/lib/identity";
import { isDecoyRequestCookie, REQUEST_COOKIE, verifyRequestCookie } from "@/lib/request-cookie";
import type { SignupError } from "@/lib/signup-copy";

/** Where signInDecision sends Spotify's 403 under SIGNUPS=invite: "/", marked as that return, so a
 *  browser with no request gets the form and an approved request is not signed in again by itself. */
export const SPOTIFY_REFUSED_HOME = "/?from=spotify";

/** The request this browser waits on: the id its signed cookie names, under SIGNUPS=invite only. */
export function pendingRequestId(value: string | undefined, now: number): string | null {
  return signupsMode() === "invite" ? verifyRequestCookie(value, now) : null;
}

/** This request's request cookie: its raw value and, when it verifies under SIGNUPS=invite, the id. */
export async function readRequestCookie(): Promise<{ value: string | undefined; rid: string | null }> {
  const value = (await cookies()).get(REQUEST_COOKIE)?.value;
  return { value, rid: pendingRequestId(value, Date.now()) };
}

/** Where a page sends a browser its gate refused (a dead grant aside): "/" while it holds a
 *  request, /login otherwise. */
export async function signedOutHome(): Promise<"/" | "/login"> {
  return (await readRequestCookie()).rid ? "/" : "/login";
}

/** The cookie's request as "/" reads it: its state, `gone` (declined, expired or unknown to the
 *  app database), or `unknown` when the read failed, which shows as waiting, never as declined. */
export type RequestRead = Exclude<RequestState, null> | "gone" | "unknown";

export async function readPendingRequest(rid: string, value: string): Promise<RequestRead> {
  let r: Awaited<ReturnType<typeof requestState>>;
  try {
    r = await requestState(rid);
  } catch (e) {
    console.error(`[signup] request state not read: ${e instanceof Error ? e.message : String(e)}`);
    return "unknown";
  }
  // A decoy (the form's answer to an address already asked for, 71724 F3) shows as a waiting request.
  // Its id is read like any other first, so the page costs the same either way.
  if (isDecoyRequestCookie(value)) return "pending";
  return r ? r.state : "gone";
}

export type HomeScreen =
  | { kind: "redirect"; to: "/home" | "/login" | "/" }
  | { kind: "form"; error: SignupError | null }
  | { kind: "pending" }
  | { kind: "approved" }
  | { kind: "mismatch"; error: SignupError | null }
  | { kind: "declined" };

/** What "/" shows a browser with no live session. `request` is null without a valid cookie;
 *  `fromSpotify` marks the return from Spotify's 403, `error` a refusal of the form. */
export function homeScreen(o: { request: RequestRead | null; fromSpotify: boolean; error: SignupError | null }): HomeScreen {
  const returned = o.fromSpotify || o.error !== null;
  if (o.request === null) return returned ? { kind: "form", error: o.error } : { kind: "redirect", to: "/home" };
  switch (o.request) {
    // Connected already: /login sends a live session on to /home and asks anyone else to sign in.
    case "claimed":
      return { kind: "redirect", to: "/login" };
    // Approved: the sign-in starts by itself, unless Spotify just refused it, which only another
    // address explains; starting it again would loop.
    case "approved":
      return returned ? { kind: "mismatch", error: o.error } : { kind: "approved" };
    // Declined or run out: say so and offer Connect Spotify; the refusal it brings back asks again.
    case "gone":
      return returned ? { kind: "form", error: o.error } : { kind: "declined" };
    // Waiting, shown on plain "/", the URL its poll refreshes.
    default:
      return returned ? { kind: "redirect", to: "/" } : { kind: "pending" };
  }
}
