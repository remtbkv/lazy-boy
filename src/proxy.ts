import { NextResponse, type NextRequest } from "next/server";
import { getToken } from "next-auth/jwt";
import { ownerUid } from "@/lib/identity";

// /usage and /admin/* are Rem's. Rem, Dec 23, 2026, on /usage: "I don't know why anyone else
// should be able to open that or even know that it exists." Anyone whose session cookie does not
// name OWNER_UID (signed out included) is rewritten to an address no route matches, so the answer
// is Next's prerendered 404, the same bytes an unknown address gets (lane 72729, measured on a
// local `next start`). The matcher keeps every other request out of this file: an unknown
// address or a bot's /robots.txt never runs a function.
//
// This is not the gate. It decodes the cookie only (no store read, no identity check, no token
// refresh), so a stale or logged-out cookie of Rem's passes, and each page still gates itself
// with requirePageUser and the admin flag before its first read (docs/SECURITY.md).
export async function proxy(req: NextRequest): Promise<NextResponse> {
  if (await namesOwner(req)) return NextResponse.next();
  return NextResponse.rewrite(new URL(MISSING, req.url));
}

/** Matches no page or route; what a rewrite to it serves is the global 404. */
export const MISSING = "/_lb-missing";

/** The secrets Auth.js decodes its session cookie with (next-auth 5.0.0-beta.31's setEnvDefaults,
 *  then @auth/core's): AUTH_SECRET, else NEXTAUTH_SECRET, else AUTH_SECRET_3, _2, _1, those set.
 *  AUTH_SECRET alone 404'd the admin on the numbered rotation list (lane 72731). */
export function authSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  const one = env.AUTH_SECRET ?? env.NEXTAUTH_SECRET;
  if (one) return [one];
  return [env.AUTH_SECRET_3, env.AUTH_SECRET_2, env.AUTH_SECRET_1].filter((s): s is string => !!s);
}

async function namesOwner(req: NextRequest): Promise<boolean> {
  const owner = ownerUid();
  const secret = authSecrets();
  if (!owner || secret.length === 0 || !req.headers.get("cookie")) return false;
  // Production's cookie is the __Secure- one; http (local) uses the plain name.
  for (const secureCookie of [true, false]) {
    try {
      const t = await getToken({ req, secret, secureCookie });
      if (t?.uid === owner) return true;
    } catch {
      /* a cookie that cannot be read names nobody */
    }
  }
  return false;
}

export const config = {
  matcher: ["/usage", "/admin/:path*"],
};
