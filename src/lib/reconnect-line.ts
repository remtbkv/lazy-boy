// /reconnect's one row (Rem's wording, Dec 23, 2026): when Lazy Boy last recorded the person's
// listening, as "Dec 23" and "7:12 PM" in their own zone, and that the history up to then is kept.
// Pure, so it is known-answer tested.

/** The row. `at`: the last successful capture (epoch ms), null when none is known, which ends the
 *  first sentence after "listening". `tzMin`: the person's UTC offset in minutes (the `tzoffset`
 *  cookie, or the offset their store last recorded). */
export function reconnectLine(at: number | null, tzMin: number): string {
  const kept = "History up until then is still retained.";
  if (at === null || !Number.isFinite(at)) return `Lazy Boy stopped recording your listening. ${kept}`;
  const local = new Date(at + tzMin * 60_000);
  const day = local.toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric" });
  // ICU puts a narrow no-break space before "PM"; the page reads it as a plain space.
  const time = local.toLocaleTimeString("en-US", { timeZone: "UTC", hour: "numeric", minute: "2-digit" }).replace(/\s/g, " ");
  return `Lazy Boy stopped recording your listening on ${day} at ${time}. ${kept}`;
}
