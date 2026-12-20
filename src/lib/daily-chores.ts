// The daily chores (QUEUE.md C2; docs/STORE_MIGRATION.md §6.7; multi-user PLAN.md §7.11), in one
// place for their two callers: `/api/cron/daily` (Vercel's cron, 09:00 UTC, vercel.json) and the
// tick (`TickDeps.dailyChores`, under `lock:daily`), which runs them when `app_meta.daily_at` is
// over 26 hours old, so either pinger covers a missed cron. They used to sit in /api/cron/sync
// behind an `x-vercel-cron` header Vercel never sends, so none of them ran from Aug 10 to the
// store split. 09:00, not sync's 07:00: the Zenbook reboots around 07:00 UTC, and the prunes and
// the ledger rows go to the telemetry store on it.
//
// Each chore is isolated: one failing never stops the rest, and every chore's outcome comes back.
// It notifies nobody (R6): the usage check's breach verdict is recorded in the outcome and the
// ledger, not raised. The per-user chores run for the admin's store, which the caller passes,
// then for every other user the claim can lease, at the database their `users` row names (lanes
// 71738 row 9, 71740 A4: before, a friend never got P2's drift heal, P3's segment recount or the
// payload rebuild that carries the healed totals to Home). Phase 4a's (daily-4a.ts: deletion retries, day 4 of `revoked`, the 14-day invite expiry, the
// sweeps, re-enabling the cron-job.org jobs; no dormant move and no twelve-month deletion, RULINGS
// Oct 15) run after them. The caller stamps `app_meta.daily_at` when the run finishes, which the
// hourly health check (§7.10) and the tick read.
import "server-only";
import { getAppMeta, recordAppEvent, setAppMeta } from "@/lib/app-db";
import { runPhase4aChores } from "@/lib/daily-4a";
import { friendStores } from "@/lib/identity-read";
import { pruneApiLog, pruneClientMetrics, readApiLogWindow, type UserStore } from "@/lib/db";
import { judgeDay, PLAYER_DAY_BAR_SEED, summarizeDay } from "@/lib/player-day";
import { runUsageCheck } from "@/lib/usage-check";
import { runBudgetChore } from "@/lib/budget/daily";
import { rekeyTokens } from "@/lib/token-rekey";

const DAY_MS = 24 * 3_600_000;

/** Yesterday's (UTC) player calls and busiest 30 s from api_log, recorded in `app_meta.player_day`;
 *  a day past `player_day_bar` (1,336 until a clean day passes it) raises one `player-day` event,
 *  which the health check reports once (lane 71750, 71735 row 8). Before the prune, so the day is
 *  whole; once per day read. */
export async function recordPlayerDay(now = Date.now()): Promise<string> {
  const start = Math.floor(now / DAY_MS) * DAY_MS - DAY_MS;
  const day = new Date(start).toISOString().slice(0, 10);
  const last = await getAppMeta("player_day");
  if (last && (JSON.parse(last) as { day?: string }).day === day) return `${day} already recorded`;
  const d = summarizeDay(day, await readApiLogWindow(start, start + DAY_MS));
  const bar = Number(await getAppMeta("player_day_bar")) || PLAYER_DAY_BAR_SEED;
  const { over, nextBar } = judgeDay(d, bar);
  if (over) await recordAppEvent("player-day", null, now);
  await setAppMeta("player_day", JSON.stringify({ ...d, bar, over }));
  if (nextBar !== bar) await setAppMeta("player_day_bar", String(nextBar));
  return `${day}: ${d.playerCalls} player calls (${d.player429} 429), busiest 30 s ${d.busiest30s}, bar ${bar}${over ? ", over" : ""}`;
}

type Chore = [name: string, run: (store: UserStore) => Promise<unknown>];

const CHORES: Chore[] = [
  // Daily heal for the all-time totals (P2), a drift recorded in meta.alltime_drift, and for the history
  // segments' counts (P3: a wrong seg_seq `n` recounted, its `v` moved); db.ts recomputeAllTimeStats.
  ["recomputeAllTimeStats", (s) => s.recomputeAllTimeStats({ heal: true })],
  // …and the heal must reach Home: the card renders the copy embedded in home_payload, which
  // only rebuilds when a play lands (audit 2026-08-19, T2.2). Full: a sync's rebuild keeps the
  // cards older than its window (lane 71738 row 2), and this is what refreshes them.
  ["rebuildHomePayload", (s) => s.rebuildHomePayload({ full: true })],
  // The player bucket's reading from yesterday's api_log, before the prune trims it.
  ["recordPlayerDay", () => recordPlayerDay()],
  // Retention, on the telemetry store. The write-path counter resets with every serverless
  // instance and may never fire (audit 2026-08-19, T2.17).
  ["pruneApiLog", pruneApiLog],
  ["pruneClientMetrics", pruneClientMetrics],
  // Spotify has flipped what played_at marks before; if it does again, every skip verdict
  // inverts silently. This logs it (skip-rule.ts playedAtConvention).
  ["checkPlayedAtConvention", (s) => s.checkPlayedAtConvention()],
  // Turso's real month-to-date usage and yesterday's reconciliation, into the ledger /usage
  // shows. Its 500 means "breach" to an external alarm; here it is only an outcome, plus the
  // pace verdict the health check turns red on.
  [
    "runUsageCheck",
    async (s) => {
      const { status, body } = await runUsageCheck();
      if (Array.isArray(body.breached)) {
        const pace = { at: Date.now(), ahead: body.breached.length > 0 };
        await s.setHealthMark("quota_pace", JSON.stringify(pace));
      }
      return status === 200 ? "ok" : `status ${status}: ${JSON.stringify(body).slice(0, 300)}`;
    },
  ],
  // The budget (CAPACITY §6): the meter's and Turso's month-to-date, projected; the record
  // /usage shows and the app-wide mode the hot paths and the health check read.
  ["runBudgetChore", () => runBudgetChore()],
  // A token-key rotation's second step (PLAN §5.3): every user_tokens blob not under TOKEN_KEYS'
  // first key written again under it, so the old key can be dropped (token-rekey.ts, 71736 F5).
  ["rekeyTokens", () => rekeyTokens()],
];

// The chores that read and heal one user's own data; every active user gets these.
const PER_USER = new Set(["recomputeAllTimeStats", "rebuildHomePayload"]);

/** The per-user chores for every leasable user but the admin, each user and chore isolated.
 *  The outcome counts users, and a failure's log line names the chore and the error with the uid
 *  masked, never data (/privacy: no account's ID in the server log, lane 71727 row 1). */
async function friendsChores(admin: UserStore): Promise<string | null> {
  let users: UserStore[];
  try {
    users = (await friendStores()).filter((s) => s.uid !== admin.uid);
  } catch (e) {
    console.error("[cron/daily] active users unread", e);
    return `failed: ${e instanceof Error ? e.message : String(e)}`;
  }
  if (users.length === 0) return null;
  let failed = 0;
  for (const store of users) {
    let ok = true;
    for (const [name, run] of CHORES) {
      if (!PER_USER.has(name)) continue;
      try {
        await run(store);
      } catch (e) {
        ok = false;
        console.error(`[cron/daily] ${name} failed for a friend: ${String(e).split(store.uid).join("<uid>")}`);
      }
    }
    if (!ok) failed++;
  }
  return `${users.length - failed} ok, ${failed} failed`;
}

/** The chores whose outcome says they did not do their work (finding 71806-F4): a throw, and the
 *  cron-job.org watchdog when a job check errs, or when it skipped in production (its two
 *  variables unset there: a health job cron-job.org disabled stays off, cronjob-jobs.ts). */
export function failedChores(out: Record<string, string>, production: boolean): string[] {
  return Object.entries(out)
    .filter(([name, o]) => o.startsWith("failed") || (name === "cronJobs" && (o.includes('"error"') || (production && o === '"skipped"'))))
    .map(([name]) => name);
}

/** Every daily chore once, each isolated, Phase 4a's after the admin's and the friends' per-user
 *  chores after those (lane 71756 F2); their outcomes by name. The failed chores' names go to
 *  `app_meta.daily_failed` (empty when none) whichever caller ran them, which the hourly health
 *  check answers `chore` on (71806-F4): the reply goes nowhere. */
export async function runDailyChores(store: UserStore): Promise<Record<string, string>> {
  const chores: Record<string, string> = {};
  for (const [name, run] of CHORES) {
    const t0 = Date.now();
    try {
      const out = await run(store);
      chores[name] = typeof out === "string" ? out : `ok ${Date.now() - t0}ms`;
    } catch (e) {
      console.error(`[cron/daily] ${name} failed`, e);
      chores[name] = `failed: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  // Phase 4a's before the friends' (lane 71756 F2): its deletions chore can wait 52 s
  // (LEASE_WINDOW_MS + 2 s) inside the tick's 60-s function, and each friend's heal and full
  // rebuild ahead of it could push it past the function's end.
  const phase4a = await runPhase4aChores();
  const friends = await friendsChores(store);
  if (friends !== null) chores.friends = friends;
  const out = { ...chores, ...phase4a };
  const failed = failedChores(out, process.env.VERCEL_ENV === "production");
  await setAppMeta("daily_failed", failed.join(",")).catch((e) => console.error(`[cron/daily] daily_failed not recorded: ${String(e)}`));
  return out;
}
