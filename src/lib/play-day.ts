// Which local day a play is filed under, for the server (db.ts: the day strip, a day's rows, the Home payload) and
// the browser (history-days.ts, den-home's search scope) alike. No React, no network.
//
// The rule (Rem, Dec 23, 2026, call 2 A; findings 8026-1, 8026-2): a play lands on the local day, in the user's own
// zone, on which it STARTED, "even though then it transitioned into the next day". The day is read off that instant
// in the zone itself, so it follows each clock change, where every play used to be shifted by the one offset in force
// now (a summer play between midnight and 1 AM showed on the day before all winter); and the zone is the user's,
// where the Home payload used New York's offset for anyone one hour from it.
//
// When a play started: Spotify stamps played_at at its END (skip-rule.ts), and the store keeps how long it ran,
// plays.listened_ms (P2: from the previous play's end, capped at the song's length; NULL until ruled). The start is
// played_at less that run. The history segments carry it per play as two numbers ([t, minute, s, 0, listenedS]): the
// end's MINUTE and the seconds from the start to that minute (startBackSec), so the server and the browser file every
// play on the same day. Until lane 72745 the second number was the run itself, taken off the floored minute: a start
// up to 59 s early, which put a song that started at 12:00:09 AM on the day before. A play not yet
// ruled (NULL) is filed by its end in the store until it rules it (a patched one in the browser takes the song's
// length, history-patch.ts, which is what the store rules a play with no predecessor).
//
// One bound on the run, MAX_RUN_S, everywhere a day is read (review of lane 72720, item 6): a play's start is never
// read as more than six hours before its end, so a day's read needs played_at only up to six hours past the day's
// end (db.ts), and the browser's day search (history-days.ts buildDay) widens by no more. A song over six hours,
// played in full, is filed six hours before its end.

import { listenedMs } from "@/lib/skip-rule";

/** A user's zone for filing plays: an IANA name, or (no zone ever published) a fixed offset in minutes east of UTC,
 *  as the `tzoffset` cookie carries it. */
export type DayZone = string | number;

/** The seconds from a play's start to the minute it ended, which the segments carry as `listenedS`: its run
 *  (plays.listened_ms; NULL is 0) less the part of it past that minute, rounded up to hold the start's whole second.
 *  0 for a play that started inside the minute it ended, whose day is that minute's. */
export function startBackSec(endMs: number, ms: number | null | undefined): number {
  const ran = ms == null || !Number.isFinite(Number(ms)) ? 0 : Number(ms);
  const back = Math.ceil((ran - (endMs - Math.floor(endMs / 60_000) * 60_000)) / 1000);
  return back > 0 ? back : 0;
}

/** The longest run a play's start is read back from its end, in seconds (the note above). */
export const MAX_RUN_S = 6 * 3600;

/** The epoch second a play is filed by: the minute it ended (epoch minutes) minus its startBackSec, at most
 *  MAX_RUN_S. */
export function playStartSec(minute: number, listenedS: number | null | undefined): number {
  return minute * 60 - Math.min(listenedS ?? 0, MAX_RUN_S);
}

/** playStartSec of a stored play: its played_at and plays.listened_ms. */
export function playStartOf(playedAt: string, listenedMs: number | null | undefined): number {
  const endMs = Date.parse(playedAt);
  return playStartSec(Math.floor(endMs / 60_000), startBackSec(endMs, listenedMs));
}

/** The local day in `zone` of a song Home watched finish (den-home's mint), as the store will file it: its end
 *  less the run the store measures, min(end − the previous song's end, the song's length) (skip-rule.ts
 *  listenedMs). `startAt` is the instant the song before it stopped (handoff.ts: the store's run starts there), null
 *  when Home never saw it, which the store reads as a play with no predecessor: the song's length. */
export function finishedPlayDay(startAt: number | null, endedAt: number, durationMs: number, zone: DayZone): string {
  const ran = listenedMs(
    startAt === null ? null : new Date(startAt).toISOString(),
    new Date(endedAt).toISOString(),
    durationMs > 0 ? durationMs : null,
  );
  return playDay(Math.floor(endedAt / 60_000), startBackSec(endedAt, ran), zone);
}

// Formatters by CANONICAL zone name (Intl's own spelling), so case variants share one; the names Intl has resolved,
// by the spelling asked, capped. Both are bounded: the formats by the zones Intl knows, the names by NAME_MEMO_MAX.
const formats = new Map<string, Intl.DateTimeFormat>();
const canonical = new Map<string, string | null>();
const NAME_MEMO_MAX = 256;

/** Intl's own spelling of `zone` ("america/new_york" → "America/New_York"); null when Intl knows no such zone. */
export function canonicalZone(zone: string): string | null {
  if (!zone || zone.length > 64) return null;
  const hit = canonical.get(zone);
  if (hit !== undefined) return hit;
  let name: string | null;
  try {
    name = new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone || null;
  } catch {
    name = null;
  }
  if (canonical.size >= NAME_MEMO_MAX) canonical.clear();
  canonical.set(zone, name);
  return name;
}

/** Whether Intl knows `zone`. */
export function isZoneName(zone: string): boolean {
  return canonicalZone(zone) !== null;
}

/** The memos' sizes, for the test that bounds them. */
export function zoneMemoSizes(): { formats: number; names: number; offsets: number } {
  return { formats: formats.size, names: canonical.size, offsets: offsets.size };
}

function zoneFormat(name: string): Intl.DateTimeFormat {
  const zone = canonicalZone(name);
  if (zone === null) throw new RangeError(`unknown time zone ${name}`);
  let f = formats.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23", // without this midnight can format as hour 24
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formats.set(zone, f);
  }
  return f;
}

// Offsets change only on the half hour in every zone in use, so one lookup per half hour serves every play in it.
const offsets = new Map<string, number>();
const OFFSET_MEMO_MAX = 50_000;

/** Minutes to ADD to UTC for `zone` at epoch second `sec` (−240 in New York's summer, −300 in its winter); a number
 *  zone is its own offset at every instant. Intl formats the instant as the zone's wall clock; that clock read as if
 *  it were UTC, minus the instant, is the offset. */
export function zoneOffsetAt(zone: DayZone, sec: number): number {
  if (typeof zone === "number") return Math.max(-720, Math.min(840, Math.round(zone) || 0));
  const slot = Math.floor(sec / 1800);
  const key = `${zone}|${slot}`;
  const hit = offsets.get(key);
  if (hit !== undefined) return hit;
  const at = slot * 1800;
  const f: Record<string, number> = {};
  for (const p of zoneFormat(zone).formatToParts(new Date(at * 1000))) if (p.type !== "literal") f[p.type] = Number(p.value);
  const off = Math.round((Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute, f.second) / 1000 - at) / 60);
  if (offsets.size >= OFFSET_MEMO_MAX) offsets.clear();
  offsets.set(key, off);
  return off;
}

/** The local day (YYYY-MM-DD) in `zone` of epoch second `sec`. */
export function dayOf(sec: number, zone: DayZone): string {
  return new Date((sec + zoneOffsetAt(zone, sec) * 60) * 1000).toISOString().slice(0, 10);
}

/** The local day in `zone` a play is filed under (playStartSec's instant). */
export function playDay(minute: number, listenedS: number | null | undefined, zone: DayZone): string {
  return dayOf(playStartSec(minute, listenedS), zone);
}

/** `day` moved by `n` calendar days. */
export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

/** The epoch second local day `day` begins in `zone`: its midnight, or the first instant of the day where a clock
 *  change skips midnight. */
export function dayStartSec(day: string, zone: DayZone): number {
  const wall = Date.parse(`${day}T00:00:00.000Z`) / 1000;
  let t = wall - zoneOffsetAt(zone, wall) * 60;
  t = wall - zoneOffsetAt(zone, t) * 60;
  // A skipped midnight: the day starts at the first whole half hour that reads as it.
  for (let i = 0; i < 4 && dayOf(t, zone) < day; i++) t += 1800;
  return t;
}

/** This runtime's own zone: the browser's, which is the user's (it publishes it as the `tzname` cookie). Its
 *  current offset when Intl names no zone. */
export function runtimeZone(): DayZone {
  try {
    const z = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (z && isZoneName(z)) return z;
  } catch {
    /* the offset below */
  }
  return -new Date().getTimezoneOffset();
}

/** The local day in `zone` the instant `ms` falls on (today, for Date.now()). */
export function todayIn(zone: DayZone, ms: number = Date.now()): string {
  return dayOf(Math.floor(ms / 1000), zone);
}
