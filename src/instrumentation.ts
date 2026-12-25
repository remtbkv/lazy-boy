// Server-side error recorder. Production RSC errors reach the browser as a digest and a
// generic line; the REAL message lives only in Vercel's runtime logs, which age out within
// the hour — twice now a digest outlived the log that could decode it (2026-08-16). So
// every server render/route error writes itself into the store (client_metrics, event
// "server-error": digest + the actual message), where /usage and any later analysis can
// read it. Best-effort by design: when the store itself is the thing that failed, this
// write fails too, and the error still surfaces normally.
import type { Instrumentation } from "next";

// `next dev` only: the wording editor's save route writes files, and answers only a request whose
// socket is this computer's (src/app/dev/wording/save/peer.ts). A build drops this branch.
export async function register(): Promise<void> {
  if (process.env.NODE_ENV === "development" && process.env.NEXT_RUNTIME === "nodejs") {
    (await import("@/app/dev/wording/save/peer")).watchPeers();
  }
}

// The row names no user, so /usage lists it for the admin and the backups keep it: it files the
// route's template (`/(app)/playlists/[id]/page`), never the raw path, which held the playlist id
// of whoever made the request (multi-user PLAN §12.2). For the same reason the message is filed
// with ids masked (lane 71723, finding 3): /privacy says these rows carry no account's ID, and a
// friend's deletion cannot find a row that names no user. The requester's uid, database names and
// 22-character ids are masked first (maskIds), then error-scrub.ts turns what else can name someone
// (e-mails, query strings, /users/ ids, bare 12-character uids) into `[id]` (lane 71737 F4), both
// before the 200-character cut.
export const onRequestError: Instrumentation.onRequestError = async (err, request, context) => {
  // db.ts is Node-only (node:fs, process.cwd). Without this guard the Edge build compiles it
  // too and every `next build` prints Edge-runtime errors that bury real warnings.
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  try {
    const { recordClientMetrics } = await import("@/lib/db");
    const { scrubErrorMessage } = await import("@/lib/error-scrub");
    const e = err as { digest?: string; message?: string };
    const uid = await requesterUid(request?.headers?.cookie);
    await recordClientMetrics([
      {
        session: "server",
        page: context?.routePath ?? "",
        event: "server-error",
        value: null,
        // Masked before the cut, so an id the 200th character splits is masked whole.
        meta: scrubErrorMessage(maskIds(`${e.digest ?? "no-digest"} ${e.message ?? String(err)}`, uid)).slice(0, 200),
      },
    ]);
  } catch {
    /* the store may be the very thing that failed — never add a second error */
  }
};

/** What a server error's message may hold of a person: the requester's own uid (db.ts's "no
 *  database is named for user <uid>"), any user database's name, a restore's `-r<N>` included, and
 *  a 22-character Spotify id (a playlist in a Spotify path, spotify/client.ts). A uid other than
 *  the requester's, outside a database name, is not recognised: a bare 12-letter word looks the same. */
export function maskIds(message: string, uid: string | null): string {
  let m = message.replace(/\blb-u-[a-z2-7]{12}(?:-r\d+)?\b/g, "lb-u-<uid>");
  if (uid) m = m.split(uid).join("<uid>");
  return m.replace(/\b[0-9A-Za-z]{22}\b/g, "<id>");
}

/** The uid the request's Auth.js session cookie names (production's `__Secure-` name, then the
 *  plain one), or null. It decodes the cookie only: no store read and no identity check, which a
 *  mask does not need. */
export async function requesterUid(cookie: string | string[] | undefined): Promise<string | null> {
  const secret = process.env.AUTH_SECRET;
  if (typeof cookie !== "string" || !cookie || !secret) return null;
  try {
    const [{ getToken }, { isUidShape }] = await Promise.all([import("next-auth/jwt"), import("@/lib/identity")]);
    for (const secureCookie of [true, false]) {
      const t = await getToken({ req: { headers: { cookie } }, secret, secureCookie });
      if (t && isUidShape(t.uid)) return t.uid;
    }
  } catch {
    /* a cookie that cannot be read names nobody */
  }
  return null;
}
