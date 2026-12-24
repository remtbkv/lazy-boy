// Small, dependency-free formatting helpers shared by the track and history UIs.
//
// HYDRATION: everything below `formatListenTime` reads either the clock (`timeAgo`,
// `dayLabel`) or the rendering runtime's zone (`exactTime`, `exactTimeShort`, `shortDate`,
// `dayLabel`). A client component that calls one of these renders it TWICE — once on the
// server, in UTC, and once in the browser, in the user's zone — so the two strings can
// differ on every load, not just across a minute boundary. Call sites that are in the first
// render carry `suppressHydrationWarning` on the smallest element that holds the text; see
// docs/GOTCHAS.md "Hydration mismatches". `formatDuration`/`formatListenTime` take a plain
// number and are safe anywhere. `clockTime` shifts the server's render by the browser's offset,
// so its two renders differ only when that offset is stale or a DST change lies between.
import { home } from "@/lib/copy/home";
import { shell } from "@/lib/copy/shell";

/** Track length, e.g. 5:29. */
export function formatDuration(ms?: number | null): string {
  // `<= 0` and NaN both render the dash — a negative used to render "-1:-1".
  if (!ms || !Number.isFinite(ms) || ms <= 0) return "—";
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** Total listening time, e.g. "2h 14m" or "45m". */
export function formatListenTime(ms: number): string {
  if (ms <= 0) return shell("SH52", { m: 0 }); // nothing reads "0m", never "<1m" (COMMON.md:163)
  const min = Math.round(ms / 60000);
  if (min < 1) return shell("SH53");
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h > 0 ? shell("SH51", { h, m }) : shell("SH52", { m });
}

/** Relative time, e.g. "2h ago". (Client-only — reads the current time.) */
export function timeAgo(iso: string): string {
  const s = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (!Number.isFinite(s)) return "—"; // unparseable input used to render "NaNmo ago"
  if (s < 60) return shell("SH43");
  const m = Math.floor(s / 60);
  if (m < 60) return shell("SH44", { n: m });
  const h = Math.floor(m / 60);
  if (h < 24) return shell("SH45", { n: h });
  const d = Math.floor(h / 24);
  if (d < 7) return shell("SH46", { n: d });
  if (d < 30) return shell("SH47", { n: Math.floor(d / 7) });
  return shell("SH48", { n: Math.floor(d / 30) });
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
 *  repeating the date on every line would be noise). The browser formats in its own zone; the
 *  server (UTC on Vercel) shifts by `tzMin`, the browser's offset from the `tzoffset` cookie,
 *  so its HTML holds the browser's text and hydration matches (7806-5, DECIDED.md Q53). A
 *  stale cookie or a time across a DST change from now still differs; which text React then
 *  shows depends on where the call site puts suppressHydrationWarning. */
export function clockTime(at: string | number, tzMin: number): string {
  const opts = { hour: "numeric", minute: "2-digit" } as const;
  if (typeof window !== "undefined") return new Date(at).toLocaleTimeString(undefined, opts);
  return new Date(new Date(at).getTime() + tzMin * 60_000).toLocaleTimeString(undefined, {
    ...opts,
    timeZone: "UTC",
  });
}

/** Calendar date as m/d/yy with no zero-padding (e.g. "6/8/26"). Local time. */
export function shortDate(iso: string): string {
  const d = new Date(iso);
  return `${d.getMonth() + 1}/${d.getDate()}/${String(d.getFullYear()).slice(-2)}`;
}

/** "Today" / "Yesterday", else short month + day (e.g. "Jun 2") — no weekday. */
export function dayLabel(day: string): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const local = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const today = new Date();
  const yest = new Date(today);
  yest.setDate(yest.getDate() - 1);
  if (day === local(today)) return shell("SH49");
  if (day === local(yest)) return shell("SH50");
  const parsed = new Date(`${day}T00:00:00`);
  // Junk in → the raw string out, matching this file's other guards ("—", never "NaN…").
  // A key that names no calendar date ("2018-02-29") parses, rolled into the next month, so
  // it must also round-trip through `local` (finding 70922-1).
  if (Number.isNaN(parsed.getTime()) || local(parsed) !== day) return day;
  return parsed.toLocaleDateString(undefined, {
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
    m < 1
      ? home("HM32")
      : m < 60
        ? home("HM33", { n: m })
        : m < 1440
          ? home("HM34", { n: Math.floor(m / 60) })
          : home(d === 1 ? "HM35" : "HM36", { n: d });
  return home("HM31", { age });
}

/** The tail Merge's and Clean's toasts add when a copy had to leave entries out: ", 3 local files
 *  or episodes left out"; empty for none (71740 For Rem 6, pending Rem). */
export function leftOutNote(n: number | undefined): string {
  if (!n || n < 1) return "";
  return n === 1 ? home("HM29") : home("HM30", { n: countText(n) });
}
