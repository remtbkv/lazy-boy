import "server-only";
import { timingSafeEqual } from "node:crypto";
import { meterRequest, meterStart } from "@/lib/budget/request-meter";

/** The CRON_SECRET check every /api/cron/* route but sync and health uses: `Authorization:
 *  Bearer $CRON_SECRET`, compared in constant time so the secret can't be guessed from
 *  response timing. Fails closed: with CRON_SECRET unset, nobody is authorized (an unset
 *  secret in a deploy would otherwise leave the routes open). CRON_SECRET_EXT opens none of
 *  these routes; sync and health take either secret through cronCaller below
 *  (docs/multi-user/PLAN.md §5.5). Every holder of either secret is listed in docs/SECURITY.md. */
export function cronAuthorized(req: Request): boolean {
  return cronCaller(req.headers.get("authorization")) === "zenbook";
}

// Which pinger is calling (docs/multi-user/PLAN.md §5.5, §7.2): the Zenbook's timer holds
// CRON_SECRET, cron-job.org holds CRON_SECRET_EXT, which opens only /api/cron/sync and
// /api/cron/health. Constant-time compares; an unset secret matches nobody (fail closed).
export type CronCaller = "zenbook" | "ext";

function safeEqual(a: string, b: string): boolean {
  // UTF-16LE: one byte pair per code unit, so distinct strings never share bytes. UTF-8 writes
  // a lone surrogate and U+FFFD as the same EF BF BD (finding 71017-2).
  const ab = Buffer.from(a, "utf16le");
  const bb = Buffer.from(b, "utf16le");
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function cronCaller(authorization: string | null): CronCaller | null {
  // The CPU meter's choke point for the cron routes (lib/budget/request-meter.ts);
  // cronAuthorized comes through here too.
  meterRequest(meterStart(), null);
  const got = authorization ?? "";
  const zen = process.env.CRON_SECRET;
  const ext = process.env.CRON_SECRET_EXT;
  if (zen && safeEqual(got, `Bearer ${zen}`)) return "zenbook";
  if (ext && safeEqual(got, `Bearer ${ext}`)) return "ext";
  return null;
}

/** The tick worker's lease, /api/cron/lease (lane 71797): `Authorization: Bearer $TICK_SECRET`,
 *  which the Zenbook's worker alone holds. Neither cron secret opens it and TICK_SECRET opens no
 *  other route, so rotating it on Vercel cuts the worker off and nothing else. Unset, or equal to
 *  a cron secret (a copy would let a pinger lease tokens), nobody. Metered as the cron routes are. */
export function leaseAuthorized(authorization: string | null): boolean {
  meterRequest(meterStart(), null);
  const tick = process.env.TICK_SECRET;
  if (!tick || tick === process.env.CRON_SECRET || tick === process.env.CRON_SECRET_EXT) return false;
  return safeEqual(authorization ?? "", `Bearer ${tick}`);
}
