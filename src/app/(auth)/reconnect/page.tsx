import { login } from "@/app/(app)/actions";
import { Button } from "@/components/ui/button";
import { ClearUserStorage } from "@/components/clear-user-storage";
import { readIdentityRow } from "@/lib/app-db";
import { auth } from "@/lib/auth";
import { forUser } from "@/lib/db";
import { reconnectLine } from "@/lib/reconnect-line";
import { logOutGate } from "@/lib/session-gate";
import { cookieTzOffsetMinutes } from "@/lib/tz";

// Decision 20 as ruled (RULINGS Oct 15 1:17 PM): a session whose Spotify grant has died gets a
// short, helpful error saying what happened and what to do, then the sign-in; never a silent
// redirect. The gated pages send a dead grant to this page. One row since Rem's review (Dec 23,
// 2026): when recording stopped, in the person's zone, and that the history up to then is kept.
// No note about removing Lazy Boy at Spotify (Rem: a person should not read that and fear their
// older data is deleted in four days).

/** The session's own last successful capture and UTC offset, or nulls. A dead-grant session is
 *  its own user's (logOutGate: the identity check allowed it and only the grant is gone), so the
 *  one read is that user's app row, plus their store's offset when the browser sent no cookie. */
async function lastCapture(): Promise<{ at: number | null; tzMin: number | null }> {
  try {
    const g = logOutGate(await auth());
    if (g.kind !== "allowed") return { at: null, tzMin: null };
    const row = await readIdentityRow(g.gate.uid);
    const at = row?.lastOkAt ?? row?.lastHarvestAt ?? null;
    if (at === null) return { at: null, tzMin: null };
    const tzMin = (await cookieTzOffsetMinutes()) ?? (await forUser(g.gate.uid).getUserTzOffset().catch(() => null));
    return { at, tzMin };
  } catch (e) {
    console.error(`[reconnect] last capture not read: ${e instanceof Error ? e.message : String(e)}`);
    return { at: null, tzMin: null };
  }
}

export default async function ReconnectPage() {
  const { at, tzMin } = await lastCapture();
  return (
    <main className="flex flex-1 items-center justify-center px-9 py-6 sm:p-6">
      {/* A sign-in starts here, so this browser forgets every user's stored data first, as /login does
          (lane 71737 F3): the next person through Connect Spotify may not be the one whose grant died. */}
      <ClearUserStorage />
      <div className="w-full max-w-sm space-y-4 text-center text-sm">
        <h1 className="text-2xl font-semibold tracking-tight">Spotify needs you to sign in again</h1>
        {/* No time without the person's zone: a UTC time would be wrong for them. */}
        <p>{reconnectLine(tzMin === null ? null : at, tzMin ?? 0)}</p>
        <form action={login}>
          <Button type="submit" size="lg" className="h-[44px] sm:h-11 w-full bg-[#fafafa] font-medium text-[#0a0a0c] hover:bg-[#fafafa]/85">
            Connect Spotify
          </Button>
        </form>
      </div>
    </main>
  );
}
