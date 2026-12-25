import { redirect } from "next/navigation";
import { login } from "@/app/(app)/actions";
import { Button } from "@/components/ui/button";
import { ClearUserStorage } from "@/components/clear-user-storage";
import { readIdentityRow } from "@/lib/app-db";
import { auth } from "@/lib/auth";
import { account } from "@/lib/copy/account";
import { forUser } from "@/lib/db";
import { reconnectLine } from "@/lib/reconnect-line";
import { logOutGate, type GateResult } from "@/lib/session-gate";
import { cookieTzOffsetMinutes } from "@/lib/tz";

// Decision 20 as ruled (RULINGS Oct 15 1:17 PM): a session whose Spotify grant has died gets a
// short, helpful error saying what happened and what to do, then the sign-in; never a silent
// redirect. The gated pages send a dead grant to this page. One row since Rem's review (Dec 23,
// 2026): when recording stopped, in the person's zone, and that the history up to then is kept.
// No note about removing Lazy Boy at Spotify (Rem: a person should not read that and fear their
// older data is deleted in four days).

/** The New York zone, for a person whose zone nothing names (Rem's; UTC would be wrong for nearly
 *  everyone, review of fix/72724-pages). */
const FALLBACK_ZONE = "America/New_York";

/** The session's gate, or null when it cannot be read (the page then renders with no time). */
async function readGate(): Promise<GateResult | null> {
  try {
    return logOutGate(await auth());
  } catch (e) {
    console.error(`[reconnect] session not read: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/** The session's own last capture and zone, or a null time. A dead-grant session is its own user's
 *  (logOutGate: the identity check allowed it and only the grant is gone), so the reads are that
 *  user's app row and their store's zone. The time is the later of the last successful step and the
 *  last harvest: a step that harvests and then hits a quota, a rate limit, a timeout or backoff
 *  records the harvest with no successful step (tick.ts), and the stop time must not be earlier than
 *  the last song recorded. The zone: the store's IANA zone (daylight time correct), else the
 *  tzoffset cookie, else the store's offset, else New York. */
async function lastCapture(g: GateResult | null): Promise<{ at: number | null; tz: string | number }> {
  try {
    if (g?.kind !== "allowed") return { at: null, tz: FALLBACK_ZONE };
    const row = await readIdentityRow(g.gate.uid);
    const stamps = [row?.lastOkAt, row?.lastHarvestAt].filter((t): t is number => typeof t === "number" && Number.isFinite(t));
    if (stamps.length === 0) return { at: null, tz: FALLBACK_ZONE };
    const at = Math.max(...stamps);
    const store = forUser(g.gate.uid);
    const zone = await store.getUserTz().catch(() => null);
    if (zone) return { at, tz: zone };
    const offset = (await cookieTzOffsetMinutes()) ?? (await store.getUserTzOffset().catch(() => null));
    return { at, tz: offset ?? FALLBACK_ZONE };
  } catch (e) {
    console.error(`[reconnect] last capture not read: ${e instanceof Error ? e.message : String(e)}`);
    return { at: null, tz: FALLBACK_ZONE };
  }
}

export default async function ReconnectPage() {
  // A healthy session (the Back button, a typed address) is not told recording stopped, and its
  // browser's stores are not cleared: it goes on to Home before anything renders.
  const g = await readGate();
  if (g?.kind === "allowed" && !g.deadGrant) redirect("/home");
  const { at, tz } = await lastCapture(g);
  return (
    <main className="flex flex-1 items-center justify-center px-9 py-6 sm:p-6">
      {/* A sign-in starts here, so this browser forgets every user's stored data first, as /login does
          (lane 71737 F3): the next person through Connect Spotify may not be the one whose grant died.
          Only on a confirmed dead grant: a gate that could not be read (null, or the identity read
          unavailable) may be a healthy session's, whose stores were wiped (lane 72734, item 4). Then,
          and for a browser with no session (a lapsed one's stores included), the previous user's
          stores stay until the next sign-in, where the (app) shell's ClearOtherUsers clears them
          (lane 72736, review 72735). */}
      {g?.kind !== "unavailable" && g?.deadGrant && <ClearUserStorage />}
      <div className="w-full max-w-sm space-y-4 text-center text-sm">
        <h1 className="text-2xl font-semibold tracking-tight">{account("AC6")}</h1>
        <p>{reconnectLine(at, tz)}</p>
        <form action={login}>
          <Button type="submit" size="lg" className="h-[44px] sm:h-11 w-full bg-[#fafafa] font-medium text-[#0a0a0c] hover:bg-[#fafafa]/85">
            {account("AC9")}
          </Button>
        </form>
      </div>
    </main>
  );
}
