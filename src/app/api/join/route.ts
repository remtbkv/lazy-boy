// The request form's POST (RULINGS Oct 15 12:46 PM; PLAN.md §12.1). No session: this is a
// friend's first visit. It stores one request through app-db.ts createJoinRequest, which bounds
// what a stranger can store and is shut under SIGNUPS=owner, and leaves the signed request cookie
// the friend's sign-in claims. It creates no database and calls nothing outside the app database.
// A plain form post (no script needed), answered 303 back to /join either way, except a cross-site
// post (403, nothing read or stored).
import { createJoinRequest, requestState } from "@/lib/app-db";
import { joinClientKey } from "@/lib/join-client";
import { readRequestCookie } from "@/lib/pending-request";
import { decoyRequestCookieHeader, requestCookieHeader } from "@/lib/request-cookie";

export const dynamic = "force-dynamic";

const MAX_BODY = 4_096;

const back = (q: string, cookie?: string) =>
  new Response(null, { status: 303, headers: { location: `/join${q}`, ...(cookie ? { "set-cookie": cookie } : {}) } });

// A page elsewhere that submits this form from a visitor's browser (71724 F1): Next's origin check
// covers server actions, not a route handler. Browsers send Sec-Fetch-Site; one too old to send it
// still sends Origin on a POST, compared with the host the way Next compares it for server actions.
// No header at all is not a browser, so not a forged visit.
function crossSite(req: Request): boolean {
  const site = req.headers.get("sec-fetch-site");
  if (site !== null) return site !== "same-origin" && site !== "none";
  const origin = req.headers.get("origin");
  if (origin === null) return false;
  const host = (req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? new URL(req.url).host).split(",")[0].trim();
  try {
    return new URL(origin).host !== host;
  } catch {
    return true; // `Origin: null` and anything else unparseable
  }
}

// The address of the request this browser's own signed cookie names, or null. Read before the insert
// on every post that carries such a cookie, so a duplicate and a new address cost the same reads.
async function ownAddress(): Promise<string | null> {
  const { rid } = await readRequestCookie();
  if (!rid) return null;
  try {
    return (await requestState(rid))?.email ?? null;
  } catch {
    return null;
  }
}

export async function POST(req: Request) {
  // Refused before the body is read: nothing stored, no cookie set or replaced.
  if (crossSite(req)) return new Response(null, { status: 403 });
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY) return back("?error=email");
  const text = await req.text();
  if (text.length > MAX_BODY) return back("?error=email");
  const form = new URLSearchParams(text);
  const now = Date.now();
  const own = await ownAddress();
  let r: Awaited<ReturnType<typeof createJoinRequest>>;
  try {
    r = await createJoinRequest({
      email: form.get("email") ?? "",
      name: form.get("name") ?? "",
      agreed: form.get("agree") === "on",
      now,
      clientKey: joinClientKey(req.headers.get("x-forwarded-for")),
    });
  } catch (e) {
    console.error(`[join] request not stored: ${String(e)}`);
    return back("?error=unavailable");
  }
  const secure = new URL(req.url).protocol === "https:";
  // An address that already has an open request is answered as a stored one, with a decoy cookie
  // that names no request, so the form tells no stranger who has asked to join (71724 F3).
  // Except when this browser's own signed cookie already names that address's request (an approved
  // friend resending it from "/"'s 403 screen, lane 72094 review): it keeps that cookie, and learns
  // nothing it did not hold, where a decoy would strand its approved request.
  if (!r.ok && r.reason === "duplicate") {
    if (own !== null && own === (form.get("email") ?? "").trim().toLowerCase()) return back("");
    return back("", decoyRequestCookieHeader(now, secure));
  }
  if (!r.ok) return back(`?error=${r.reason}`);
  return back("", requestCookieHeader(r.id, now, secure));
}
