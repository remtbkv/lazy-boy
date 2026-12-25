// The tails Merge's and Clean's toasts add. Apart from format.ts, which every track list loads: these
// read Home's copy module, which only Home's page needs.
import { home } from "@/lib/copy/home";
import { countText } from "@/lib/format";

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
