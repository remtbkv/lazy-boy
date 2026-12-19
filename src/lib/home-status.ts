// Home's two status lines (the rate-limit cooldown and the capture warning) as /api/sync last
// said them. Home renders them from its server render; a tab stays open for hours, and the lines
// were frozen at that render: "plays are held up; next retry ~2:30 PM" still showing at 6 PM, a
// cooldown or a capture stop that began later never showing (lane 71787, finding 3). SyncOnLoad
// passes every /api/sync reply here, and HomeNotices follows the latest. Browser module: one
// tab, one value. Framework-free, so it is known-answer tested.
import type { CaptureHealth } from "@/lib/capture-health";

export type HomeStatus = { health: CaptureHealth | null; rpCooldownUntil: number };

/** What Home shows: the rate-limit line while the cooldown is ahead of `now` (0 = no line), and
 *  the capture line otherwise, because while the cooldown holds it already says why nothing is
 *  landing. */
export function homeLines(s: HomeStatus, now: number): { until: number; health: CaptureHealth | null } {
  const until = s.rpCooldownUntil > now ? s.rpCooldownUntil : 0;
  return { until, health: until > 0 ? null : s.health };
}

let latest: HomeStatus | null = null;
const subscribers = new Set<() => void>();

export function latestHomeStatus(): HomeStatus | null {
  return latest;
}

export function subscribeHomeStatus(f: () => void): () => void {
  subscribers.add(f);
  return () => void subscribers.delete(f);
}

const isHealth = (h: unknown): h is CaptureHealth =>
  !!h &&
  typeof (h as CaptureHealth).ok === "boolean" &&
  ((h as CaptureHealth).staleForMs === null || typeof (h as CaptureHealth).staleForMs === "number") &&
  ((h as CaptureHealth).reason === null || (h as CaptureHealth).reason === "signed out" || (h as CaptureHealth).reason === "stale");

/** Take the status from a /api/sync reply. A reply without one (freeze, an error, an older
 *  deployment) keeps the last. */
export function noteStatusReply(body: unknown): void {
  const c = (body as { capture?: unknown } | null)?.capture as { health?: unknown; rpCooldownUntil?: unknown } | null | undefined;
  if (!c || typeof c.rpCooldownUntil !== "number" || !Number.isFinite(c.rpCooldownUntil)) return;
  if (c.health !== null && !isHealth(c.health)) return;
  latest = { health: c.health, rpCooldownUntil: c.rpCooldownUntil };
  for (const f of [...subscribers]) f();
}
