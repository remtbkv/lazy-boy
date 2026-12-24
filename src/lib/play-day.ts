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
// the end's MINUTE minus the whole seconds listened, the two numbers the history segments carry per play
// ([t, minute, s, 0, listenedS]), so the server and the browser file every play on the same day. A play not yet
// ruled (NULL) is filed by its end until the store rules it.

/** A user's zone for filing plays: an IANA name, or (no zone ever published) a fixed offset in minutes east of UTC,
 *  as the `tzoffset` cookie carries it. */
export type DayZone = string | number;

/** plays.listened_ms as the whole seconds the segments carry: `Math.round(ms / 1000)`, 0 for NULL. */
export function listenedSec(ms: number | null | undefined): number {
  return ms == null || !Number.isFinite(Number(ms)) ? 0 : Math.round(Number(ms) / 1000);
}

/** The epoch second a play is filed by: the minute it ended (epoch minutes) minus the seconds it ran. */
export function playStartSec(minute: number, listenedS: number | null | undefined): number {
  return minute * 60 - (listenedS ?? 0);
}

/** playStartSec of a stored play: its played_at and plays.listened_ms. */
export function playStartOf(playedAt: string, listenedMs: number | null | undefined): number {
  return playStartSec(Math.floor(Date.parse(playedAt) / 60_000), listenedSec(listenedMs));
}

const formats = new Map<string, Intl.DateTimeFormat>();
/** Whether Intl knows `zone`. */
export function isZoneName(zone: string): boolean {
  if (!zone || zone.length > 64) return false;
  try {
    zoneFormat(zone);
    return true;
  } catch {
    return false;
  }
}
function zoneFormat(zone: string): Intl.DateTimeFormat {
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
