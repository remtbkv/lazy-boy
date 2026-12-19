// The hourly health check's verdict (docs/multi-user/PLAN.md §7.10). Pure, so each condition
// has a known answer (tests/isolation/health.test.ts); /api/cron/health gathers the inputs.
//
// It answers red with a one-word reason and nothing about anyone's listening. An input that
// cannot be measured is null and listed as unchecked, never read as healthy or as red:
//   - isolation events: rows in the app database's `events` (isolation.ts) that no check has
//     reported; the route marks them `alarmed`, so each turns it red once; the app database
//     not answering = unchecked;
//   - the daily chores' stamp (`daily_at`, written when /api/cron/daily finishes); never
//     stamped yet = unchecked; and the chores the last run says failed (`daily_failed`, 71806-F4),
//     since the stamp is written whatever failed;
//   - Turso's month-to-date pace, as the daily chores' usage check last measured it; no
//     verdict in the last 26 hours (unconfigured, or the platform API down) = unchecked, and a
//     mark over 50 hours old is red (71806-F5: the platform token dead blinds both Turso guards);
//   - the played_at convention, as the daily chores' check last found it on the owner's store
//     (a switch is Spotify-wide): red when inverted; no result in the last 26 hours = unchecked;
//   - the budget (CAPACITY §6, src/lib/budget/): red while the stored app-wide mode or any
//     dimension in the latest daily record is economy or freeze (the two part when the mode's
//     write fails after the record's); neither recorded yet = unchecked, and so is one
//     unreadable while the other says normal;
//   - the CPU meter: red when it has written nothing for six hours, or never (every cron tick
//     is metered, so a healthy meter writes every few minutes); telemetry down = unchecked;
//   - the cron secrets: red while CRON_SECRET and CRON_SECRET_EXT are both set and equal
//     (cron-job.org's secret then opens every cron route, docs/SECURITY.md); never unchecked.
//   - the player bucket: the daily chores' `player-day` event (daily-chores.ts recordPlayerDay,
//     a day past the most player calls the app had run without a 429), red once as `player-day`.
//   - token blobs under a key other than TOKEN_KEYS' first (token-keys.ts blobsOffFirstKey):
//     red at every check until the daily chore has moved them, so a key rotation reads as
//     unfinished until it is (71736 F5); TOKEN_KEYS unset or malformed, or the count failing,
//     = unchecked.
//   - each pinger (the Zenbook's timer, cron-job.org): red when its own stamp (`tick_at:zenbook`,
//     `tick_at:ext`, written on every call of the tick, refused or not) is over 30 minutes old,
//     so the app running on one pinger alone is an e-mail; never stamped yet = unchecked.
//   - the telemetry store itself (finding 71806-F3): red once its meter read has failed for
//     TELEMETRY_DOWN_MS, timed from the first failed check (`app_meta.telemetry_down_since`).
// The owner's capture uses capture-health.ts's rule over his sync_state row (capture-read.ts):
// red when he has no usable grant, or when his last successful cron step is over 30 minutes
// old. Each step stamps `last_ok_at` whether or not it harvested, so a quiet evening stays green.
// That is also why a recently-played ban needs its own input (lane 71784 F3): during one every
// step harvests nothing and still stamps `last_ok_at`, so `spotify-ban` is red while the
// bucket's stored cooldown (`app_meta` `cooldown:recently-played`, capture-read.ts) has time left.
import type { CaptureHealth } from "@/lib/capture-health";
import type { Mode } from "@/lib/budget/modes";

export type HealthInputs = {
  /** Isolation events committed after the last one a check reported (row id; at most 48 hours back); null = not measurable. */
  isolationEvents: number | null;
  ownerCapture: CaptureHealth | null;
  /** What the recently-played bucket's cooldown has left (a QUOTA_EXCEEDED ban); over 0 is red.
   *  The route reads it beside the owner's capture; absent = not given. */
  rpCooldownLeftMs?: number;
  /** Age of the daily chores' completion stamp; null = not measurable. */
  dailyAgeMs: number | null;
  /** Turso's month-to-date reads ahead of the month's pace; null = not measurable. */
  quotaAhead: boolean | null;
  /** The daily check found played_at to be start stamps (skip-rule.ts playedAtConvention), as
   *  its last mark says; null = no mark from the last 26 hours; absent = not given. */
  conventionInverted?: boolean | null;
  /** The age of the chores' last pace mark when one exists (finding 71806-F5); absent = never
   *  written. Read only when quotaAhead is null. */
  quotaPaceAgeMs?: number;
  /** The worst of the stored app-wide budget mode and the daily record's; null = neither readable,
   *  or one unreadable while the other says normal. */
  budgetMode: Mode | null;
  /** Since the meter's last write (Infinity = never); null = not measurable. */
  meterAgeMs: number | null;
  /** CRON_SECRET and CRON_SECRET_EXT both set and equal; absent = not equal. */
  cronSecretsEqual?: boolean;
  /** Token blobs not under TOKEN_KEYS' first key; null = not measurable; absent = not gathered. */
  offFirstKey?: number | null;
  /** Since each pinger last called the tick (`app_meta` `tick_at:<pinger>`); null = never
   *  stamped; absent = not given. */
  pingerAgeMs?: { zenbook: number | null; ext: number | null };
  /** How long the telemetry store has failed the meter read, from the first failed check since
   *  the last that answered (finding 71806-F3); absent or 0 = it answered. */
  telemetryDownMs?: number;
  /** The last daily run's failed chores (`app_meta.daily_failed`, finding 71806-F4); absent or
   *  empty = none failed. */
  failedChores?: string[];
  /** Phase 4a's conditions, from the app database (app-db.ts readHealth); absent before it. */
  app?: AppHealth;
};

/** What the app database says (PLAN.md §7.10, Phase 4a): events not yet reported, by code, and
 *  users stuck in a state someone must act on. Counts only: nothing about anyone's listening. */
export type AppHealth = {
  events: Record<string, number>;
  /** `revoked` or `deleting` for over a day: a deletion that is not finishing (§12.3). */
  stuckDeletions: number;
  /** A friend `needs_reconnect` for over six hours. */
  reconnect: number;
  /** A friend in `backoff`, or left `paused` (the restore runbook, §12.5), with no success for over six hours. */
  backoff: number;
  /** An active friend holding a token, not paused, with no successful step for over two hours,
   *  whatever stopped the steps (finding 71806-F1). */
  friendCapture: number;
  /** A friend `removed` from the allowlist for over seven days: Rem's `user.mjs --remove`. */
  removed: number;
};

export type HealthReason =
  | "isolation"
  | "grant"
  | "event"
  | "owner-capture"
  /** Spotify's recently-played ban: no user's plays past their last 50 are being kept. */
  | "spotify-ban"
  | "daily"
  | "chore"
  | "quota-pace"
  /** Spotify's played_at no longer looks like an end stamp: every skip verdict is inverted. */
  | "convention"
  | "budget"
  | "meter"
  | "cron-secrets"
  /** One pinger has not called the tick for over 30 minutes: capture runs on the other alone. */
  | "pinger-zenbook"
  | "pinger-ext"
  | "telemetry"
  | "deletion"
  | "reconnect"
  | "backoff"
  | "friend-capture"
  | "removed"
  /** A day whose player calls passed the most the app had run without a 429 (player-day.ts). */
  | "player-day"
  | "token-key";
export type HealthVerdict = { ok: boolean; reasons: HealthReason[]; unchecked: string[] };

export const DAILY_STALE_MS = 26 * 3_600_000;
export const METER_QUIET_MS = 6 * 3_600_000;
/** Each pinger calls every 2 minutes; 30 minutes quiet is a stopped one (lane 71784 F6). */
export const PINGER_QUIET_MS = 30 * 60_000;
/** A pace mark this old is red (71806-F5): two daily runs in a row measured nothing, which is a
 *  dead platform token or a changed usage body, not a blip. Between DAILY_STALE_MS and this it is
 *  unchecked. */
export const QUOTA_PACE_DEAD_MS = 50 * 3_600_000;
/** The telemetry store failing this long is red: the second failed hourly check in a row, so one
 *  blip (Dec 19's 28 minutes) stays green and the Zenbook off for hours does not. */
export const TELEMETRY_DOWN_MS = 50 * 60_000;

// The event codes that mean one user's data, token or database met another's (§6.5).
export const ISOLATION_CODES = ["owner-mismatch", "cache-stamp", "token-owner", "decrypt"];
const GRANT_CODES = ["invalid-grant", "grant-wide", "revoked"];
// The daily chores' player-bucket reading (lane 71750, 71735 row 8): its own reason, not "event".
const PLAYER_DAY_CODE = "player-day";

/** How many of the unreported events are isolation events (the input Phase 1 could not measure). */
export function isolationCount(app: AppHealth): number {
  return ISOLATION_CODES.reduce((n, c) => n + (app.events[c] ?? 0), 0);
}

export function healthVerdict(i: HealthInputs): HealthVerdict {
  const reasons: HealthReason[] = [];
  const unchecked: string[] = [];
  if (i.isolationEvents === null) unchecked.push("isolation");
  else if (i.isolationEvents > 0) reasons.push("isolation");
  if (i.ownerCapture === null) unchecked.push("owner-capture");
  else if (!i.ownerCapture.ok) reasons.push("owner-capture");
  if ((i.rpCooldownLeftMs ?? 0) > 0) reasons.push("spotify-ban");
  if (i.dailyAgeMs === null) unchecked.push("daily");
  else if (i.dailyAgeMs > DAILY_STALE_MS) reasons.push("daily");
  if (i.failedChores?.length) reasons.push("chore");
  if (i.quotaAhead === null) {
    if ((i.quotaPaceAgeMs ?? 0) > QUOTA_PACE_DEAD_MS) reasons.push("quota-pace");
    else unchecked.push("quota-pace");
  } else if (i.quotaAhead) reasons.push("quota-pace");
  if (i.conventionInverted === null) unchecked.push("convention");
  else if (i.conventionInverted) reasons.push("convention");
  if (i.budgetMode === null) unchecked.push("budget");
  else if (i.budgetMode !== "normal") reasons.push("budget");
  if (i.meterAgeMs === null) unchecked.push("meter");
  else if (i.meterAgeMs > METER_QUIET_MS) reasons.push("meter");
  if (i.cronSecretsEqual) reasons.push("cron-secrets");
  if (i.offFirstKey === null) unchecked.push("token-key");
  else if (i.offFirstKey !== undefined && i.offFirstKey > 0) reasons.push("token-key");
  if (i.pingerAgeMs) {
    for (const p of ["zenbook", "ext"] as const) {
      const age = i.pingerAgeMs[p];
      if (age === null) unchecked.push(`pinger-${p}`);
      else if (age > PINGER_QUIET_MS) reasons.push(`pinger-${p}`);
    }
  }
  if ((i.telemetryDownMs ?? 0) > TELEMETRY_DOWN_MS) reasons.push("telemetry");
  if (i.app) {
    const codes = Object.keys(i.app.events).filter((c) => i.app!.events[c] > 0);
    if (codes.some((c) => GRANT_CODES.includes(c))) reasons.push("grant");
    if (codes.some((c) => !GRANT_CODES.includes(c) && !ISOLATION_CODES.includes(c) && c !== PLAYER_DAY_CODE)) reasons.push("event");
    if (codes.includes(PLAYER_DAY_CODE)) reasons.push("player-day");
    if (i.app.stuckDeletions > 0) reasons.push("deletion");
    if (i.app.reconnect > 0) reasons.push("reconnect");
    if (i.app.backoff > 0) reasons.push("backoff");
    if (i.app.friendCapture > 0) reasons.push("friend-capture");
    if (i.app.removed > 0) reasons.push("removed");
  }
  return { ok: reasons.length === 0, reasons, unchecked };
}
