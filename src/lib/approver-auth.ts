// The approver's secret (lane 71775): the Zenbook's approver sends `x-approver-secret:
// $APPROVER_SECRET` to /api/admin/requests. Fails closed: an unset secret, or one shorter than
// 32 characters, answers 503 to everyone, so a deployment without it never opens the routes; a
// missing or wrong header answers 401. The compare runs over SHA-256 digests in constant time,
// so neither the secret nor its length can be read from response timing. A cookie opens nothing
// here: the routes read this header alone. Every holder of the secret is listed in docs/SECURITY.md.
import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";
import { meterRequest, meterStart } from "@/lib/budget/request-meter";

export const APPROVER_HEADER = "x-approver-secret";
export const APPROVER_SECRET_MIN = 32;

const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();

const answer = (status: number, error: string) =>
  Response.json({ error }, { status, headers: { "cache-control": "no-store" } });

/** null when the caller holds APPROVER_SECRET; otherwise the response to send (503 or 401). */
export function approverRefusal(req: Request, env: Record<string, string | undefined> = process.env): Response | null {
  // The CPU meter's choke point for these routes, as cronCaller() is for the cron's.
  meterRequest(meterStart(), null);
  const secret = env.APPROVER_SECRET ?? "";
  if (secret.length < APPROVER_SECRET_MIN) return answer(503, "the approver is not configured");
  const got = req.headers.get(APPROVER_HEADER) ?? "";
  if (!timingSafeEqual(digest(got), digest(secret))) return answer(401, "unauthorized");
  return null;
}
