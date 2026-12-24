// The day strip's width across a refresh (finding 7919-1, lane 8575). No React, no network.
import type { DayStats } from "@/lib/db";

/** The days the refresh's strip reads (history-actions.ts refreshHistoryAction): the first
 *  paint's 14 (db.ts HOME_DAILY_DAYS). */
export const REFRESH_STRIP_DAYS = 14;

/** The first local day of the refresh's window on local day `today` (YYYY-MM-DD): db.ts
 *  readDailyStats reads from the local midnight `days + 2` days back. */
export function refreshWindowStart(today: string, days: number = REFRESH_STRIP_DAYS): string {
  return new Date(Date.parse(`${today}T00:00:00.000Z`) - (days + 2) * 86_400_000).toISOString().slice(0, 10);
}

/** The strip after a refresh: the server's answer, then the cards the strip already held that
 *  are older than the answer's oldest card.
 *
 *  "Show more days" and "See all" extend the strip by CARDS (a slice of the full daily set), but
 *  the refresh's getDailyStats reads `days` as a CALENDAR window, so on any history with days
 *  off it answers fewer cards than were shown. The held cards past its oldest are older than
 *  today-2 (the answer spans at least 16 calendar days or 14 cards), frozen days, so keeping
 *  them costs no store read where reading the full set on every refresh would read all of
 *  history (lane 8575's REPORT.md). No cap: DayCards slices to its rung, and at "See all" a cap
 *  would drop the oldest card with no chevron left to bring it back.
 *
 *  An empty answer (no counted play in the window) keeps the held cards older than the window's
 *  first day, `windowStart` (refreshWindowStart): the cards "See all" put up stay, where the
 *  empty answer used to drop every one of them at the next refresh (finding 70155-12; Rem, Dec
 *  23, 2026, call 17 A). A held card inside the window goes: the answer says it has no counted
 *  play now. Without `windowStart` an empty answer is taken as it is. */
export function keepOlderCards(fresh: DayStats[], held: DayStats[], windowStart?: string): DayStats[] {
  const oldest = fresh[fresh.length - 1]?.day ?? windowStart;
  if (!oldest) return fresh;
  const older = held.filter((d) => d.day < oldest);
  return older.length ? [...fresh, ...older] : fresh;
}
