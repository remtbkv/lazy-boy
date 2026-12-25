// Small formatting helpers shared by the track and history UIs.
//
// HYDRATION: a client component renders TWICE, once on the server (UTC on Vercel) and once in the
// browser, and the two strings must match. `clockTime`, `shortDate` and `dayLabel` take the
// person's zone (or their today), never the runtime's, and a pinned locale, so they do (lane
// 72783). `timeAgo` reads the clock and `exactTime` (without its `timeZone`)/`exactTimeShort` the
// runtime's zone: keep those out of a first render; see docs/GOTCHAS.md "Hydration mismatches".
// `formatDuration`/`formatListenTime` take a plain number and are safe anywhere.
import { addDays, dayOf, type DayZone } from "@/lib/play-day";

/** Track length, e.g. 5:29. */
export function formatDuration(ms?: number | null): string {
  // `<= 0` and NaN both render the dash — a negative used to render "-1:-1".
  if (!ms || !Number.isFinite(ms) || ms <= 0) return "—";
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Total listening time, e.g. "2h 14m" or "45m". */
export function formatListenTime(ms: number): string {
  if (ms <= 0) return "0m"; // nothing reads "0m", never "<1m" (COMMON.md:163)
  const min = Math.round(ms / 60000);
  if (min < 1) return "<1m";
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/** Relative time, e.g. "2h ago". (Client-only — reads the current time.) */
export function timeAgo(iso: string): string {
  const s = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (!Number.isFinite(s)) return "—"; // unparseable input used to render "NaNmo ago"
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d ago`;
  if (d < 30) return `${Math.floor(d / 7)}w ago`;
  return `${Math.floor(d / 30)}mo ago`;
}

/** Exact local timestamp for hover titles, e.g. "Jun 1, 2026, 4:30 PM". `timeZone`: an IANA zone
 *  for server code naming something for a user (Save queue, lane 71740 A9); without it the
 *  runtime's own zone, which is UTC on the server. */
export function exactTime(iso: string, timeZone?: string): string {
  return new Date(iso).toLocaleString(undefined, {
    timeZone,
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** Compact exact time without the year, e.g. "Jun 6, 9:29 AM" — for dense rows where the
 *  full year is noise. The full `exactTime` (with year) is fine as a hover tooltip. */
export function exactTimeShort(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

/** Time of day only, e.g. "4:30 PM" (Home's day rows already sit under a picked day, so
 *  repeating the date on every line would be noise), on the clock of `tz`, the person's zone. */
export function clockTime(at: string | number, tz: DayZone): string {
  const [local, timeZone] =
    typeof tz === "string" ? [new Date(at), tz] : [new Date(new Date(at).getTime() + tz * 60_000), "UTC"];
  // Some runtimes put a narrow no-break space before "PM"; the server and the browser must agree.
  return local.toLocaleTimeString("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).replace(/\s/g, " ");
}

/** Calendar date as m/d/yy with no zero-padding (e.g. "6/8/26"), in `tz`, the person's zone. */
export function shortDate(iso: string, tz: DayZone): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "—";
  const [y, m, d] = dayOf(Math.floor(t / 1000), tz).split("-").map(Number);
  return `${m}/${d}/${String(y).slice(-2)}`;
}

/** "Today" / "Yesterday", else short month + day (e.g. "Jun 2") — no weekday. `today`: the
 *  person's local day (play-day.ts todayIn), so the label never depends on where it renders. */
export function dayLabel(day: string, today: string): string {
  const parsed = new Date(`${day}T00:00:00Z`);
  // Junk in → the raw string out, matching this file's other guards ("—", never "NaN…").
  // A key that names no calendar date ("2018-02-29") parses, rolled into the next month, so
  // it must also round-trip (finding 70922-1).
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== day) return day;
  if (day === today) return "Today";
  if (addDays(day, 1) === today) return "Yesterday";
  return parsed.toLocaleDateString("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
  });
}

/** A count as the app's messages show it, with thousands separators: 1,234 (COMMON.md "counts with
 *  separators"; Rem's call 12, Dec 23, 2026). */
export function countText(n: number): string {
  return n.toLocaleString("en-US");
}

/** The tail Clean's toast adds naming the library scan it checked against: ", checked against your
 *  library as of 12 min ago"; empty without a time (Rem's call 8 A, Dec 23, 2026). */
export function scanNote(iso: string | undefined, nowMs: number = Date.now()): string {
  const t = iso ? Date.parse(iso) : NaN;
  if (!Number.isFinite(t)) return "";
  const m = Math.max(0, Math.floor((nowMs - t) / 60_000));
  const d = Math.floor(m / 1440);
  const age =
    m < 1 ? "just now" : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.floor(m / 60)} h ago` : `${d} day${d === 1 ? "" : "s"} ago`;
  return `, checked against your library as of ${age}`;
}

/** The tail Merge's and Clean's toasts add when a copy had to leave entries out: ", 3 local files
 *  or episodes left out"; empty for none (71740 For Rem 6, pending Rem). */
export function leftOutNote(n: number | undefined): string {
  if (!n || n < 1) return "";
  return n === 1 ? ", 1 local file or episode left out" : `, ${countText(n)} local files or episodes left out`;
}
