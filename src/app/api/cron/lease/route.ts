import { leasableUids, recordLeases } from "@/lib/app-db";
import { tokenForTick } from "@/lib/auth";
import { leaseAuthorized } from "@/lib/cron-auth";
import { friendsLinkingOn, signupsMode } from "@/lib/identity";
import { runLease } from "@/lib/tick-lease";
import { mintGroupToken } from "@/lib/turso-platform";

// The Zenbook tick worker's credential lease (src/lib/tick-lease.ts; design c, lane 71781 §4c;
// lane 71797). POST with `Authorization: Bearer $TICK_SECRET` and `{ store?: boolean, uids?:
// string[] }`; the reply holds a 2-hour store token when asked, and each asked user's current
// Spotify access token, never a refresh token. TICK_SECRET's one holder, the worker, is listed in
// docs/SECURITY.md. Nothing is cached anywhere along the way.
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function POST(req: Request) {
  const r = await runLease(
    {
      now: Date.now,
      authorized: leaseAuthorized,
      signups: signupsMode,
      friendsLinking: friendsLinkingOn,
      leasable: leasableUids,
      tokenFor: tokenForTick,
      mintStoreToken: () => mintGroupToken("2h"),
      telemetryToken: () => process.env.TELEMETRY_AUTH_TOKEN || null,
      record: recordLeases,
    },
    req.headers.get("authorization"),
    () => req.json(),
  );
  return Response.json(r.body, { status: r.status, headers: { "cache-control": "no-store" } });
}
