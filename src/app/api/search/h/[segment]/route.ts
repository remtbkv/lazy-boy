import { forUser } from "@/lib/db";
import { requireRouteUser } from "@/lib/require-user";
import { meteredBody } from "@/lib/budget/request-meter";
import { isSegmentKey } from "@/lib/history-segments";
import { HISTORY_SEGMENT_SHAPE } from "@/lib/search-shape";

// One history segment (multi-user PLAN §9.1, P3): a UTC month's plays (`YYYY-MM`) or the catalog's
// (`catalog`), in the wire format of src/lib/history-segments.ts, built by getHistorySegment in
// src/lib/db.ts. GET /api/search/h/<segment>?v=<epoch>.<version>&s=<shape>. Home's manifest
// names each segment's version; the browser asks for the segments whose stored copy it does not
// match, and the version in the URL does the job an ETag does elsewhere.
//
// Same gate and privacy as the other search routes: gated before the first read, `private,
// no-store`, the uid only in the body (`u`), never in the path. The answers:
//   200  the current body. When the store's version is not the URL's (a write moved it, a
//        restore's new epoch, or no `v` given), X-Segment-Version names the one served.
//   400  a segment that is neither `YYYY-MM` nor `catalog`, no `s`, or a malformed `v`.
//   409  `s` names another shape than this build serves (a tab from another deploy);
//        X-Segment-Shape names this build's. No store read.
//   404  a segment the store has no version row for (not in the manifest).
//   503  the store cannot say the version (the read failed, or a seg_seq row is malformed).
// Size: a body is cached as one Data Cache item, stamped with its owner and JSON-encoded twice
// (next 16.2.6 unstable-cache.js:18-30, incremental-cache/index.js:472-473); an item over 2 MiB
// is not stored and every request rebuilds that segment. A month is a small part of that; the
// catalog has no date bound (PLAN: "the catalog segment splits by size if it ever grows").
export const dynamic = "force-dynamic";

const HEADERS = { "Cache-Control": "private, no-store" };
const VERSION = /^[a-z0-9]{1,64}\.\d{1,15}$/;

function refuse(status: number, extra: Record<string, string> = {}): Response {
  return new Response(null, { status, headers: { ...HEADERS, ...extra } });
}

export async function GET(req: Request, { params }: { params: Promise<{ segment: string }> }) {
  const user = await requireRouteUser();
  if (user instanceof Response) return user;

  const { segment } = await params;
  const url = new URL(req.url);
  const want = url.searchParams.get("v");
  const shape = url.searchParams.get("s");
  if (!isSegmentKey(segment) || shape === null || (want !== null && !VERSION.test(want))) return refuse(400);
  if (shape !== HISTORY_SEGMENT_SHAPE) return refuse(409, { "X-Segment-Shape": HISTORY_SEGMENT_SHAPE });

  const store = forUser(user.uid);
  let body;
  try {
    const manifest = await store.getHistoryManifest();
    const row = manifest.segments.find(([s]) => s === segment);
    if (!row) return refuse(404);
    if (!Number.isSafeInteger(row[1]) || !Number.isSafeInteger(row[2])) return refuse(503);
    body = await store.getHistorySegment(segment, row[1]);
  } catch {
    return refuse(503);
  }
  if (!body) return refuse(404);

  const headers: Record<string, string> = { ...HEADERS, "Content-Type": "application/json" };
  if (body.v !== want) headers["X-Segment-Version"] = body.v;
  return new Response(meteredBody(JSON.stringify(body)), { headers });
}
