// Server-side error recorder. Production RSC errors reach the browser as a digest and a
// generic line; the REAL message lives only in Vercel's runtime logs, which age out within
// the hour — twice now a digest outlived the log that could decode it (2026-08-16). So
// every server render/route error writes itself into the store (client_metrics, event
// "server-error": digest + the actual message), where /usage and any later analysis can
// read it. Best-effort by design: when the store itself is the thing that failed, this
// write fails too, and the error still surfaces normally.
import type { Instrumentation } from "next";

// The row names no user, so /usage lists it for the admin and the backups keep it: it files the
// route's template (`/(app)/playlists/[id]/page`), never the raw path, which held the playlist id
// of whoever made the request (multi-user PLAN §12.2). The message is scrubbed before it is cut to
// 200 characters (error-scrub.ts, lane 71737 F4): ids, e-mails and query strings become `[id]`.
export const onRequestError: Instrumentation.onRequestError = async (err, _request, context) => {
  // db.ts is Node-only (node:fs, process.cwd). Without this guard the Edge build compiles it
  // too and every `next build` prints Edge-runtime errors that bury real warnings.
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  try {
    const { recordClientMetrics } = await import("@/lib/db");
    const { scrubErrorMessage } = await import("@/lib/error-scrub");
    const e = err as { digest?: string; message?: string };
    await recordClientMetrics([
      {
        session: "server",
        page: context?.routePath ?? "",
        event: "server-error",
        value: null,
        meta: `${e.digest ?? "no-digest"} ${scrubErrorMessage(e.message ?? String(err))}`.slice(0, 200),
      },
    ]);
  } catch {
    /* the store may be the very thing that failed — never add a second error */
  }
};
