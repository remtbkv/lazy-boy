// Telemetry rows that ride the CPU meter's flush (lane 71734 R2). Every Spotify call wrote its
// own api_log row (spotify/client.ts), and each harvest its own ledger row, one telemetry round
// trip apiece: about 2,000 a day for an app-heavy user, each costing Vercel CPU. Inside a
// metered request (request-meter.ts holds the rule: its own record, or the `(after)` row of the
// work it handed on, still open), db.ts queues the statement here instead, and the meter writes
// the queue in the same batch as its own rows when that record closes, in after(). Anywhere else
// (a script, a test, work no metered row is waiting for) the caller writes the row at once, as
// before. A batch the store refuses comes back for the next one, up to three tries a row; past
// 5,000 rows the oldest go first, so a dead telemetry store costs memory that is bounded.
//
// One queue per process on globalThis, for the reason request-meter.ts gives: each Next bundle
// gets its own copy of a module.
import type { InStatement } from "@libsql/client";

export const TELEMETRY_QUEUE_MAX = 5_000;
export const TELEMETRY_MAX_TRIES = 3;

export type QueuedRow = { stmt: InStatement; tries: number };
type Queue = { rows: QueuedRow[]; hold: (() => boolean) | null };

const g = globalThis as unknown as { __lbTelemetryQueue?: Queue };
const q = (g.__lbTelemetryQueue ??= { rows: [], hold: null });

/** The meter's rule for whether a flush is coming for the work running now. */
export function setTelemetryHold(hold: (() => boolean) | null): void {
  q.hold = hold;
}

/** Queue `stmt` for the meter's next flush; false when no flush is coming, and the caller
 *  writes it now. Never throws. */
/** Whether a row written now would be queued (a metered record of the running work is open). */
export function telemetryHeld(): boolean {
  try {
    return !!q.hold?.();
  } catch {
    return false;
  }
}

export function deferTelemetry(stmt: InStatement): boolean {
  try {
    if (!q.hold?.()) return false;
  } catch {
    return false;
  }
  q.rows.push({ stmt, tries: 0 });
  if (q.rows.length > TELEMETRY_QUEUE_MAX) q.rows.splice(0, q.rows.length - TELEMETRY_QUEUE_MAX);
  return true;
}

/** Everything queued, in order; the queue is left empty. */
export function takeTelemetry(): QueuedRow[] {
  const taken = q.rows;
  q.rows = [];
  return taken;
}

/** A batch the store refused: its rows go back ahead of anything queued since, one try spent. */
export function returnTelemetry(rows: QueuedRow[]): void {
  const kept = rows.map((r) => ({ ...r, tries: r.tries + 1 })).filter((r) => r.tries < TELEMETRY_MAX_TRIES);
  q.rows = [...kept, ...q.rows];
  if (q.rows.length > TELEMETRY_QUEUE_MAX) q.rows.splice(0, q.rows.length - TELEMETRY_QUEUE_MAX);
}

/** How many rows wait (tests, diagnostics). */
export function queuedTelemetry(): number {
  return q.rows.length;
}
