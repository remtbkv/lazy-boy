import { cookies, headers } from "next/headers";
import { currentMode } from "@/lib/budget/mode";
import { readCapture } from "@/lib/capture-read";
import { SYNC_INTERVAL_MS, SYNC_ON_LOAD } from "@/lib/budget/modes";
import { TAB_TIMER_WHILE_CRON_MS } from "@/lib/budget/sync-interval";
import { forUser } from "@/lib/db";
import { requireRouteTabUser } from "@/lib/tab-user";
import { runOpenApp } from "@/lib/sync/tick";
import { liveTickDeps } from "@/lib/sync/tick-deps";
import { allowUserCall, OPEN_APP_LOAD_LIMIT } from "@/lib/user-bucket";

// The open app's sync (docs/multi-user/PLAN.md §7.6). SyncOnLoad pings this on load, every 2 min
// while the tab is visible, and on a return to the tab; `x-sync: load` marks the load and the
// return. It runs the cron's own step (sync/tick.ts runOpenApp) under the cron's own lease, so an
// open tab and a tick never work on one user at once:
//   - a load or a return probes /me/player and harvests when the policy says so: a track change
//     the probe saw, or a change the brake held back, at least 60 s after the last harvest;
//   - the 2-minute timer runs a step only when no tick's claim has answered in 5 minutes (both
//     pingers down, or every claim failing; `claim_at`), so an open app keeps capturing on its own.
//     While ticks run, the reply's `timerMs` moves the timer's next post 10 minutes on (lane 71734 R6);
//   - every ping stamps `sync_state.tab_at`, so while the tab is open the cron harvests each track
//     change at once; with no ping in 5 minutes a change waits for a 20-minute batch (lane 71805).
// Before Phase 3 this harvested whenever the last harvest was a minute old, playing or not,
// which an app-heavy friend's open tab would have turned into ~240 scarce calls a day.
export async function POST(req: Request) {
  // The gate first, so an unauthenticated POST costs no tokens read.
  const user = await requireRouteTabUser(req);
  if (user instanceof Response) return user;
  // Every 200 carries the tab's next interval (CAPACITY §6; lib/budget/sync-interval.ts); in
  // freeze the route does nothing and the cron tick alone captures.
  const mode = await currentMode();
  const intervalMs = SYNC_INTERVAL_MS[mode];
  if (!SYNC_ON_LOAD[mode]) return Response.json({ ok: true, skipped: "freeze", intervalMs });
  // The browser's offset and IANA zone, written only when they change (PLAN §4.3): the Home
  // payload buckets days in them on the write path, where there is no cookie.
  // A write that changed either value rebuilds the Home payload after the step below (lane 71769,
  // 71740 A10): one built before the zone arrived (a first harvest from a tick, or from a first
  // POST sent before TimezoneCookie wrote its cookies) otherwise kept New York's days until the
  // next play landed.
  const store = forUser(user.uid);
  const jar = await cookies();
  const offset = Number(jar.get("tzoffset")?.value);
  const zone = jar.get("tzname")?.value;
  const tzChanged = Promise.all([
    Number.isFinite(offset) ? store.setUserTzOffset(Math.max(-720, Math.min(840, Math.round(offset)))).catch(() => false) : false,
    zone ? store.setUserTz(zone).catch(() => false) : false,
  ]).then(([a, b]) => a || b);
  // A load probes /me/player, the player bucket every user shares, and its lease ends with the
  // step: ten a minute per user (PLAN §6.6), so a tab flipping visibility in a loop cannot run it
  // up; past that the load waits like the timer, which still stands in when no tick has run.
  const load =
    (await headers()).get("x-sync") === "load" &&
    allowUserCall("open-app-load", user.uid, Date.now(), OPEN_APP_LOAD_LIMIT.limit, OPEN_APP_LOAD_LIMIT.windowMs);
  try {
    const r = await runOpenApp(liveTickDeps(), { uid: user.uid, load });
    // After the step, so a harvest's own rebuild cannot land last with the old zone.
    if (await tzChanged) {
      await store.rebuildHomePayload().catch((e) => console.error("[home-payload] rebuild after zone change failed", e));
    }
    // The timer's next post: 10 minutes while ticks run, since until then it does nothing
    // (sync-interval.ts TAB_TIMER_WHILE_CRON_MS, lane 71734 R6); the interval otherwise.
    const timerMs = r.reason === "cron" ? Math.max(intervalMs, TAB_TIMER_WHILE_CRON_MS) : intervalMs;
    // Home's two status lines (the cooldown, the capture health) as they stand after the step, so an
    // open Home follows them (lib/home-status.ts; lane 71787, finding 3). Read after the step, which
    // may stamp last_ok_at; one app-database statement. A failed read leaves the lines as they were.
    const capture = await readCapture(user.uid).catch(() => null);
    return Response.json({ ok: true, ...r, intervalMs, timerMs, capture });
  } catch (e) {
    console.error("[sync] open-app step failed", e);
    return Response.json({ ok: false, error: "sync failed" }, { status: 500 });
  }
}
