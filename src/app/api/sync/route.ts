import { cookies } from "next/headers";
import { afterResponse } from "@/lib/after-response";
import { spotifyAccessTokenFor } from "@/lib/auth";
import { forUser } from "@/lib/db";
import { requireRouteUser } from "@/lib/require-user";
import { spotifyClient, SpotifyError } from "@/lib/spotify";
import { syncRecentPlays } from "@/lib/sync/history";
import { currentMode } from "@/lib/budget/mode";
import { SYNC_INTERVAL_MS, SYNC_ON_LOAD } from "@/lib/budget/modes";

// In-app history sync. SyncOnLoad pings this on load, every 2 min while the tab is visible (the reply's interval:
// 5 in economy and freeze), and on tab-focus; this server-side debounce coalesces those (and multiple tabs / quick
// navigations) so we only actually hit Spotify when a sync is genuinely due. Half the client's 2-min cadence (a fifth of
// economy's 5), so a tab's timed polls are never debounced by its previous sync; a poll under 60 s after any sync, the
// cron tick's included, is skipped. The Zenbook's 2-min timer and the cron-job.org job → /api/cron/sync capture whether or not the app is open.
const STALE_MS = 60 * 1000;

export async function POST() {
  // The gate first, so an unauthenticated POST costs no tokens read.
  const user = await requireRouteUser();
  if (user instanceof Response) return user;
  // Every 200 carries the tab's next interval (CAPACITY §6; lib/budget/sync-interval.ts); in
  // freeze the route syncs nothing and the cron tick alone captures.
  const mode = await currentMode();
  const intervalMs = SYNC_INTERVAL_MS[mode];
  if (!SYNC_ON_LOAD[mode]) return Response.json({ ok: true, skipped: "freeze", intervalMs });
  const accessToken = await spotifyAccessTokenFor(user.uid);
  if (!accessToken) {
    return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
  }
  const store = forUser(user.uid);
  // Publish the browser's tz offset so write-path day bucketing (the home payload) and
  // cookie-less requests use the reader's zone instead of a hardcoded one. Fire-and-forget;
  // setUserTzOffset writes the row only when the offset differs from the stored one.
  const tzRaw = Number((await cookies()).get("tzoffset")?.value);
  if (Number.isFinite(tzRaw)) {
    void store.setUserTzOffset(Math.max(-720, Math.min(840, Math.round(tzRaw)))).catch(() => {});
  }
  const last = await store.getLastSync();
  if (last && Date.now() - new Date(last).getTime() < STALE_MS) {
    return Response.json({ ok: true, skipped: true, intervalMs });
  }
  // last_sync is stamped only once a sync's Spotify read lands, so POSTs that overlap all pass
  // the check above; claim the window as the cron tick does, so one of them syncs (finding
  // 71087-1). A failed claim skips, as the tick's failed stamp does. STALE_MS - 1: a lock is
  // free only once its expiry has passed (db.ts acquireLock), so this one frees at 60 s, where
  // the check above lets a sync through.
  let claimed: string | null;
  try {
    claimed = await store.acquireLock("onload-sync", STALE_MS - 1);
  } catch (e) {
    console.error("[sync] onload claim failed", e);
    return Response.json({ ok: true, skipped: "store unavailable", intervalMs });
  }
  if (!claimed) return Response.json({ ok: true, skipped: true, intervalMs });
  try {
    const { added, skipped } = await syncRecentPlays(
      spotifyClient(user.uid, accessToken, false, "onload-sync"),
      store,
    );
    // The open tab's share of the burn, kept separate from the cron's: the debounce above returned for the calls
    // that did no work, and a cooldown skip (skipped) did none either, so what is ledgered really synced.
    if (!skipped) afterResponse(() => store.ledgerSyncCall("sync_onload", added));
    return Response.json({ ok: true, added, skipped, intervalMs });
  } catch (e) {
    // A rate-limit self-heals; don't 500 the open app's background poll over it.
    if (e instanceof SpotifyError && e.status === 429) {
      return Response.json({ ok: true, skipped: "rate-limited", intervalMs });
    }
    return Response.json(
      { ok: false, error: e instanceof Error ? e.message : "sync failed" },
      { status: 500 },
    );
  }
}
