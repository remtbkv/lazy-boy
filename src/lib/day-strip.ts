// The day strip's width across a refresh (finding 7919-1, lane 8575). No React, no network.
import type { DayStats } from "@/lib/db";

/** The strip after a refresh: the server's answer, then the cards the strip already held that
 *  are older than the answer's oldest card.
 *
 *  "Show more days" and "See all" extend the strip by CARDS (a slice of the full daily set), but
 *  the refresh's getDailyStats reads `days` as a CALENDAR window, so on any history with days
 *  off it answers fewer cards than were shown. The held cards past its oldest are older than
 *  today-2 (the answer spans at least 16 calendar days or 14 cards), frozen days, so keeping
 *  them costs no store read where reading the full set on every refresh would read all of
 *  history (lane 8575's REPORT.md). No cap: DayCards slices to its rung, and at "See all" a cap
 *  would drop the oldest card with no chevron left to bring it back. An empty answer is taken
 *  as it is. */
export function keepOlderCards(fresh: DayStats[], held: DayStats[]): DayStats[] {
  const oldest = fresh[fresh.length - 1]?.day;
  if (!oldest) return fresh;
  const older = held.filter((d) => d.day < oldest);
  return older.length ? [...fresh, ...older] : fresh;
}
