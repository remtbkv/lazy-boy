import "server-only";
import { cookies } from "next/headers";
import type { UserStore } from "@/lib/db";
import { canonicalZone, type DayZone } from "@/lib/play-day";

// The user's UTC offset in minutes (minutes to ADD to UTC for their local time, e.g.
// +120 for UTC+2). Set from the browser by TimezoneCookie and read here so day-bucketed
// history queries group by the user's local day, not Turso's UTC. Defaults to 0 (UTC)
// when the cookie isn't present yet (first paint before the client sets it).
export async function tzOffsetMinutes(store: UserStore): Promise<number> {
  const c = await cookieTzOffsetMinutes();
  if (c !== null) return c;
  // No cookie (first paint, or a request that lost it): the last offset any browser
  // published beats UTC — a cookie-less refresh used to re-bucket the whole strip in UTC
  // against a payload bucketed locally (audit 2026-08-19, T2.20).
  return (await store.getUserTzOffset().catch(() => null)) ?? 0;
}

/** The `tzoffset` cookie alone, clamped as above; null when the request has none. No store read.
 *  An empty or blank value is none: Number("") is 0, which read as UTC (review of fix/72724-pages). */
export async function cookieTzOffsetMinutes(): Promise<number | null> {
  const v = (await cookies()).get("tzoffset")?.value;
  if (v === undefined || v.trim() === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(-720, Math.min(840, Math.round(n))) : null;
}

/** The person's zone as this request's cookies name it: the IANA zone (`tzname`), which holds for any date, else the
 *  current offset (`tzoffset`); null when it has neither. No store read. */
export async function cookieDayZone(): Promise<DayZone | null> {
  return canonicalZone((await cookies()).get("tzname")?.value ?? "") ?? (await cookieTzOffsetMinutes());
}

/** The zone this request files plays in (lib/play-day.ts; Rem, Dec 23, 2026, call 2 A): the browser's IANA zone
 *  (the `tzname` cookie TimezoneCookie writes), else the last one any browser published (meta user_tz), else the
 *  fixed offset tzOffsetMinutes() reads, as every day read used before a zone existed. */
export async function tzDayZone(store: UserStore): Promise<DayZone> {
  // Intl's own spelling, so a case variant keys the same cached day reads (review of lane 72720, item 6).
  const name = canonicalZone((await cookies()).get("tzname")?.value ?? "");
  if (name) return name;
  const stored = await store.getUserTz().catch(() => null);
  if (stored) return stored;
  return tzOffsetMinutes(store);
}
