// The cron tick (docs/multi-user/PLAN.md §7.2), with every dependency injected so the simulated
// environment runs it whole (tests/isolation/t4-tick.test.ts, t13-tick-callers.test.ts). The route
// (`/api/cron/sync`, Phase 3's turn) passes the real ones: cron-auth.ts's caller, app-db.ts's
// queue, forUser's stores, auth.ts's tokenForTick, next/server's after(), the daily route's chores.
//
//   0. The caller is named by its secret. Only the Zenbook's can get a non-200: 503 when the admin
//      has no token row or is not active, or when two or more users, or the admin, failed to
//      decrypt in the last tick, read from the app database before anything else. cron-job.org
//      always gets a bare {"ok":true}: it disables a job after a run of failures, and it keeps
//      response bodies, where per-user outcomes would record when each friend listens.
//   1. The stamp: one tick per window (45 s in Phase 3, 90 s for the interim pinger, §7.9).
//   2. The claim, one attempt and 5 s: every due active user leased, joined to their token row and
//      database name. If it fails the tick ends. One that answers stamps `claim_at` (the open
//      tab's fallback reads it, §7.6).
//   3. Steps under Promise.allSettled, 15 s each (step.ts), each released from its outcome.
//   4. At most one library rescan, after the harvests, with at least 10 s of the 20 left.
//   5. The reply within 20 s; whatever has not finished goes to after(). cron-job.org's caller
//      hears {"ok":true} before any of it and the whole tick runs in after(): it records each
//      run's duration, and a reply that waited for the work would say when someone listened.
//      The Zenbook's reply names the admin's step and gives a friend's its code alone, so the
//      Zenbook's ping.log holds no record of when a friend listens (RULES 11; PHASE3.md §4.11).
//   6. The daily chores in after() when `daily_at` is over 26 hours old, under `lock:daily`.
// Then the bookkeeping only the tick can do: a 403 "not registered" marks a friend `removed` only
// when it is theirs alone (refused twice, someone else's calls working in between); an invalid_grant
// stops the user and decides the verdict at once, with no second refresh of that token (Rem, Dec 19,
// 2:58 AM; lane 71808); two or more users, or the admin, hit within 24 h is an app-wide event (step 3).
import { randomUUID } from "node:crypto";
import * as appDb from "@/lib/app-db";
import type { Claim, ClaimedUser, OwnerAlarmRow, Release } from "@/lib/app-db";
import { BRAKE_ON } from "@/lib/brake";
import { LIBRARY_RESCAN_MS, type Mode } from "@/lib/budget/modes";
import type { CronCaller } from "@/lib/cron-auth";
import { DAILY_STALE_MS } from "@/lib/health";
import {
  EARLY_MS,
  IDLE_PROBE_EVERY_MS,
  PROBE_EVERY_MS,
  backoffMs,
  dormant,
  nextDue,
  syncStateFor,
  type HarvestTrigger,
} from "@/lib/harvest-policy";
import type { Uid } from "@/lib/identity";
import { SpotifyError, spotifyClient, type OwnedToken } from "@/lib/spotify";
import { LIBRARY_SCAN_PACE_MS } from "@/lib/sync/library";
import {
  logStoreFailure,
  NoTokenError,
  OPEN_TURN,
  runStep,
  type StepCode,
  type StepOutcome,
  type StepStore,
  type StepView,
  type Turn,
  type TurnBucket,
} from "@/lib/sync/step";
import { RefreshError, type UserTokens } from "@/lib/token-core";

/** The app-database statements the tick runs (app-db.ts in production). */
export type TickQueue = Pick<
  typeof appDb,
  | "readOwnerAlarm"
  | "stampTick"
  | "countOpenRequests"
  | "claimDueUsers"
  | "claimUser"
  | "releaseLease"
  | "countRpCall"
  | "extendCooldown"
  | "moveStatus"
  | "recordAppEvent"
  | "grantFailuresSince"
  | "claimRescan"
  | "scheduleRescan"
  | "acquireAppLock"
  | "releaseAppLock"
  | "setAppMeta"
  | "getAppMeta"
  | "markGrantDead"
  | "decideDeadGrant"
  | "stampTab"
>;
export const appQueue: TickQueue = appDb;

export type TickConfig = {
  /** 45 s from Phase 3's turn; 90 s while the interim pinger runs alone (§7.9). */
  stampWindowMs: number;
  signups: "owner" | "invite";
  /** FRIENDS_LINKING as Vercel reads it (identity.ts friendsLinkingOn; the worker's from Vercel's
   *  stamp in its own claim, ops/zenbook-tick/deps.ts): held songs are delivered only when true
   *  (docs/FRIENDS.md §10). */
  friendsLinking?: boolean;
  /** Hourly until the first friend; 2 hours from Phase 4a (§7.4). */
  backstopMs: number;
  /** brake.ts BRAKE_ON: off in Phase 3, on from Phase 4a. */
  brakeOn: boolean;
  stepMs: number;
  replyMs: number;
  rescanMinLeftMs: number;
};

/** The tick's numbers (§7.2): 15 s a step, a reply within 20 s, a rescan only with 10 s left; from
 *  Phase 4a the 2-hour backstop (§7.4) and the brake on (§7.5). */
export const PHASE3_TICK = {
  stampWindowMs: 45_000,
  backstopMs: 7_200_000,
  brakeOn: BRAKE_ON,
  stepMs: 15_000,
  replyMs: 20_000,
  rescanMinLeftMs: 10_000,
} as const;

export type TickDeps = {
  /** The tick's clock: every due time and policy decision reads it. */
  now: () => number;
  caller: (authorization: string | null) => CronCaller | null;
  queue: TickQueue;
  /** The user's store, from the claimed row's uid and db_name (forUser checks the pair). */
  storeFor: (user: ClaimedUser) => StepStore;
  /** auth.ts tokenForTick: throws every failure; a dead grant after stopping the user and
   *  discarding the row (token-core.ts). */
  tokenFor: (uid: Uid) => Promise<UserTokens | null>;
  /** The tokens in the blob the claim read (token-store-app.ts tokensFromBlob, lane 71734 R3); null
   *  or a throw sends the step to `tokenFor`. Absent: every step reads through `tokenFor`. */
  tokenFromClaim?: (uid: Uid, blob: string, expiresAt: number) => Promise<UserTokens | null>;
  after: (work: Promise<unknown>) => void;
  /** The meter's per-day counts of the tick's work (request-meter.ts meterTickCounts, lane 71734
   *  R0): steps run, steps that harvested (a recently-played call), rescans. The cron tick only. */
  countTick?: (c: { steps: number; harvests: number; rescans: number }) => void;
  /** The daily route's chores (§7.11), idempotent and resumable. */
  dailyChores: () => Promise<void>;
  /** The budget's app-wide mode (src/lib/budget/mode.ts currentMode, CAPACITY §6). */
  budgetMode: () => Promise<Mode>;
  /** friends/deliver.ts deliverHeld: songs friends queued for a user, run by that user's step when
   *  its probe saw a player, only under SIGNUPS=invite with FRIENDS_LINKING on (docs/FRIENDS.md §6,
   *  §10). Absent: none. */
  deliverHeld?: (uid: Uid, add: (uri: string) => Promise<void>, deadline: number) => Promise<unknown>;
  config: TickConfig;
};

export type StepReport = { uid: Uid; outcome: StepCode | "pending"; trigger?: HarvestTrigger; added?: number };
/** `body` is what the caller hears; `detail` is every step in full, for the tests (never sent). */
export type TickReply = { status: number; body: Record<string, unknown>; detail?: { steps: StepReport[]; rescan?: string } };

export type OwnerAlarm = "no-admin" | "admin-status" | "no-token" | "decrypt";

/** The owner alarm's verdict (§7.2 step 0, §5.3). */
export function ownerAlarm(a: OwnerAlarmRow): OwnerAlarm | null {
  if (a.adminStatus === null) return "no-admin";
  if (a.adminStatus !== "active") return "admin-status";
  if (!a.adminHasToken) return "no-token";
  if (a.adminDecrypt || a.decryptUsers >= 2) return "decrypt";
  return null;
}

const TAB_TAKES_OVER_MS = 5 * 60_000;
/** A tab's claim that took longer than this leaves under 30 s of its 50 s lease. */
const TAB_CLAIM_LATE_MS = 20_000;
export const DAILY_LOCK_MS = 15 * 60_000;
const RESCAN_RETRY_MS = 10 * 60_000;
const RESCAN_ACTIVE_MS = 30 * 60_000;
const RESCAN_IDLE_MS = 150 * 60_000;
/** A rescan its deadline cut (a long Liked list's read, 71740 A5) carries on this soon. */
const RESCAN_RESUME_MS = 2 * 60_000;
const GRANT_WINDOW_MS = 24 * 3_600_000;

function withDeadline<T>(p: Promise<T>, at: number, late: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<T>((r) => {
    timer = setTimeout(() => r(late()), Math.max(0, at - Date.now()));
  });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

const failed = (code: StepCode): StepOutcome => ({
  code,
  trigger: null,
  added: 0,
  harvestedAt: null,
  probe: null,
  cooldown: null,
});

/** A getter bound to one claimed user: one token read per step, reused while it has a minute
 *  left. It starts from the blob the claim read with the lease when that has over a minute left
 *  (lane 71734 R3), so a fresh user's step reads no `user_tokens` row; a blob that does not
 *  decrypt, or names someone else, or no `fromClaim`, takes the read below, whose failures
 *  give the step its codes as before. */
function boundToken(user: ClaimedUser, read: TickDeps["tokenFor"], fromClaim?: TickDeps["tokenFromClaim"]): () => Promise<OwnedToken> {
  const uid = user.uid;
  let held: UserTokens | null = null;
  let claimTried = false;
  return async () => {
    if (held && Date.now() / 1000 < held.expiresAt - 60) return { uid: held.uid, accessToken: held.accessToken };
    if (!claimTried && fromClaim && user.blob !== null && user.expiresAt !== null && Date.now() / 1000 < user.expiresAt - 60) {
      claimTried = true;
      const c = await fromClaim(uid, user.blob, user.expiresAt).catch(() => null);
      if (c && c.uid === uid && Date.now() / 1000 < c.expiresAt - 60) {
        held = c;
        return { uid: c.uid, accessToken: c.accessToken };
      }
    }
    const t = await read(uid);
    if (!t) throw new NoTokenError();
    if (t.uid !== uid) throw new Error("token owner mismatch");
    held = t;
    return { uid: t.uid, accessToken: t.accessToken };
  };
}

/** What the queue keeps after a step. A user claimed early (an open tab's load) keeps their due
 *  time unless it was a backoff's; a due one moves two minutes on (five when idle), or into backoff.
 *  A dormant friend's next step is the next backstop (lane 71769, 71740 For Rem 4). */
function releaseFor(u: ClaimedUser, o: StepOutcome, now: number, backstopMs: number, asleep: boolean): Release {
  const early = u.nextProbeAt > now + EARLY_MS;
  // A step that worked ends a backoff: the user rejoins at their phase as one who fell behind,
  // not at the backoff's end, up to 60 minutes away (71739 finding 4).
  const ended = early && u.state === "backoff";
  const keepsDue = early && !ended;
  // A dormant friend's next step is the next backstop: 2 hours after the last harvest.
  if (asleep && (o.code === "ok" || o.code === "quota" || o.code === "rate-limited" || o.code === "no-token")) {
    const last = o.harvestedAt ?? u.lastHarvestAt ?? now;
    return {
      state: "idle", // unprobed, so never known to be playing
      nextProbeAt: Math.max(last + backstopMs, nextDue(u.uid, u.nextProbeAt, now)),
      failures: 0,
      lastError: o.code === "ok" ? null : o.code,
      lastOkAt: o.code === "ok" ? now : null,
      lastHarvestAt: o.harvestedAt,
    };
  }
  switch (o.code) {
    case "ok":
    case "quota":
    case "rate-limited":
    // No token row costs one app-database read and no Spotify call; staying on the 2-minute
    // cadence means capture resumes within two minutes of the next sign-in.
    case "no-token": {
      const state = syncStateFor(o.probe, now);
      // Idle users every 5 minutes (lane 71750, 71735 row 6); no token stays on 2 (above).
      const every = state === "idle" && o.code !== "no-token" ? IDLE_PROBE_EVERY_MS : PROBE_EVERY_MS;
      return {
        state,
        nextProbeAt: keepsDue ? u.nextProbeAt : nextDue(u.uid, ended ? now - every : u.nextProbeAt, now, every),
        failures: 0,
        lastError: o.code === "ok" ? null : o.code,
        lastOkAt: o.code === "ok" ? now : null,
        lastHarvestAt: o.harvestedAt,
      };
    }
    case "invalid-grant":
      // Not leasable once needs_reconnect.
      return { state: "idle", nextProbeAt: u.nextProbeAt, failures: u.failures, lastError: "invalid_grant", lastOkAt: null, lastHarvestAt: null };
    default:
      return {
        state: "backoff",
        nextProbeAt: now + backoffMs(u.failures + 1),
        failures: u.failures + 1,
        lastError: o.code,
        lastOkAt: null,
        lastHarvestAt: o.harvestedAt,
        // withDeadline does not stop the step: it may still call Spotify and record.
        keepLease: o.code === "timeout",
      };
  }
}

type Served = { user: ClaimedUser; store: StepStore | null; token: () => Promise<OwnedToken>; outcome: StepOutcome | null };

const toServe = (deps: TickDeps, claim: Claim): Served[] =>
  claim.users.map((user) => ({ user, store: null, token: boundToken(user, deps.tokenFor, deps.tokenFromClaim), outcome: null }));

/** Run the claimed users' steps, filling in each outcome as it lands (so a reply sent before the
 *  last one shows the rest as pending), and release each from its outcome. `clock` is the tick's
 *  time now. */
async function serve(
  deps: TickDeps,
  claim: Claim,
  served: Served[],
  tick: string,
  now: number,
  clock: () => number,
  openApp: boolean,
): Promise<void> {
  const { config, queue } = deps;
  // After a recently-played refusal, until a harvest lands: one per tick, so the users the ban held
  // back do not all send at the lapse, each into a ban one call can test (71735 finding 3).
  let harvestTaken = false;
  const view: StepView = {
    now,
    rpTotal: claim.rpTotal,
    users: claim.activeUsers,
    brakeOn: config.brakeOn,
    backstopMs: config.backstopMs,
    cooldowns: claim.cooldowns,
    openApp,
    takeHarvest: claim.rpProbation ? () => !harvestTaken && (harvestTaken = true) : null,
    turn: reprobeTurns(claim.cooldowns, now),
  };
  // An open tab's step is never dormant: the friend is using the app.
  const asleep = (u: ClaimedUser) => !openApp && dormant(u, now);

  const settle = async (s: Served, o: StepOutcome) => {
    if (o.cooldown) {
      await queue.extendCooldown(o.cooldown.bucket, o.cooldown.until).catch((e) => console.error(`[tick] cooldown: ${String(e)}`));
    }
    // A blob or key the deployment cannot read: nothing about the user is written (§5.3), and
    // the lease lapses on its own.
    if (o.code === "decrypt") return;
    const released = await queue.releaseLease(s.user.uid, tick, clock(), releaseFor(s.user, o, now, config.backstopMs, asleep(s.user)));
    if (o.code === "invalid-grant" && released) {
      // §5.4 step 1: stop at once and keep the data. Only once the release has landed, so a step
      // that outlived its lease writes nothing. The request path's one batch (status by
      // compare-and-set, the event, the queue marker), so a user stopped here is always counted
      // by the two-or-more rule (71736 F6). Then steps 3-5 at once, with no second refresh (lane
      // 71808). The production token read (tokenForTick) has already done both and discarded
      // the row, so this compare-and-set finds the user stopped and writes nothing.
      if (await queue.markGrantDead(s.user.uid, now)) await queue.decideDeadGrant(s.user.uid, now);
    }
  };

  await Promise.allSettled(
    served.map(async (s) => {
      const deadline = Date.now() + config.stepMs;
      let o: StepOutcome;
      try {
        s.store = deps.storeFor(s.user);
        const u = s.user;
        o = await withDeadline(
          runStep(
            {
              uid: u.uid,
              isAdmin: u.isAdmin,
              store: s.store,
              token: s.token,
              deadline,
              queue: { lastHarvestAt: u.lastHarvestAt, quotaDay: u.quotaDay, rpCalls: u.rpCalls, tabAt: u.tabAt, countRpCall: (day) => queue.countRpCall(u.uid, day) },
              dormant: asleep(u),
              deliverHeld:
                deps.deliverHeld && config.signups === "invite" && config.friendsLinking === true
                  ? (add, dl) => deps.deliverHeld!(u.uid, add, dl)
                  : undefined,
            },
            view,
          ),
          deadline,
          () => failed("timeout"),
        );
      } catch (e) {
        // A user database refused (a wrong owner, behind on schema): that user's step skips.
        logStoreFailure("open", s.user.uid, s.user.isAdmin, e);
        o = failed("store-error");
      }
      s.outcome = o;
      // A friend's uid stays out of the line and its error text (lane 71727 row 1, logStoreFailure's rule).
      if (o.code !== "not-registered")
        await settle(s, o).catch((e) =>
          console.error(`[tick] release${s.user.isAdmin ? ` ${s.user.uid}` : ""}: ${s.user.isAdmin ? String(e) : String(e).split(s.user.uid).join("<uid>")}`),
        );
    }),
  );

  // §7.8: a 403 "not registered" removes a friend only when the refusal is theirs alone, and
  // never the admin. When every user fails that way (the owner's Premium lapsing looks like this)
  // everyone backs off. A success from before the refusals began proves nothing, and users on
  // different minutes meet the onset on different ticks, so the evidence must come after it: the
  // friend was refused at their previous step too, and someone else's calls worked since that
  // refusal (in this tick, or a success the claim saw stamped later). That previous refusal's
  // release set next_probe_at to its tick plus backoffMs(failures), which dates it.
  const notRegistered = served.filter((s) => s.outcome?.code === "not-registered");
  if (notRegistered.length > 0) {
    const okNow = served.filter((s) => s.outcome?.code === "ok").map((s) => s.user.uid);
    for (const s of notRegistered) {
      const u = s.user;
      const refusedAt = u.nextProbeAt - backoffMs(u.failures);
      const alone =
        u.lastError === "not-registered" &&
        (okNow.some((uid) => uid !== u.uid) || claim.okRecent.some((o) => o.uid !== u.uid && o.at > refusedAt));
      if (alone && !u.isAdmin && (await queue.moveStatus(u.uid, "active", "removed", now).catch(() => false))) {
        // Capture for this friend stops here: the next hourly check reports it (`event`), where
        // the `removed` clock alone waited seven days (finding 71806-F2).
        await queue.recordAppEvent("removed", u.uid, now).catch((e) => console.error(`[tick] removed event: ${String(e)}`));
        await queue.releaseLease(s.user.uid, tick, clock(), { ...releaseFor(s.user, s.outcome!, now, config.backstopMs, asleep(s.user)), state: "idle" }).catch(() => {});
      } else {
        await settle(s, s.outcome!).catch(() => {});
      }
    }
  }

  // §5.4 step 3: two or more users, or the admin, hit within 24 hours is Spotify's event, not
  // theirs; the health check reports it, and nothing moves toward deletion.
  if (served.some((s) => s.outcome?.code === "invalid-grant")) {
    const hit = await queue.grantFailuresSince(now - GRANT_WINDOW_MS).catch(() => null);
    if (hit && (hit.users >= 2 || hit.admin)) await queue.recordAppEvent("grant-wide", null, now).catch(() => {});
  }
}

/** The cron rescan's Spotify client: patient, paced like the client kick's scan (sync/library.ts). */
export const rescanClient = (uid: Uid, token: () => Promise<OwnedToken>) =>
  spotifyClient(uid, token, true, "cron-library-scan", LIBRARY_SCAN_PACE_MS);

/** At most one library rescan (§7.7), for the most overdue user whose step succeeded, and none
 *  while the library bucket cools down (a long ban on it, client.ts). The budget's mode sets a
 *  floor under the next one's distance (2 hours in economy) or stops them (freeze), CAPACITY §6. */
async function maybeRescan(deps: TickDeps, claim: Claim, served: Served[], now: number, deadline: number): Promise<string | null> {
  if (now < (claim.cooldowns.library ?? 0)) return null;
  const mode = await deps.budgetMode();
  const floorMs = LIBRARY_RESCAN_MS[mode];
  if (floorMs === null) return null;
  // A dormant friend gets none (harvest-policy.ts dormant); the tick's rescan is never an open tab's.
  const due = served
    .filter((s) => s.outcome?.code === "ok" && s.store && !dormant(s.user, now) && (s.user.nextRescanAt === null || s.user.nextRescanAt <= now))
    .sort((a, b) => (a.user.nextRescanAt ?? 0) - (b.user.nextRescanAt ?? 0));
  const s = due[0];
  if (!s || !(await deps.queue.claimRescan(s.user.uid, now, now + RESCAN_RETRY_MS))) return null;
  const outcome = await s.store!.rescanLibrary(rescanClient(s.user.uid, s.token), deadline);
  // The client's kick holds the user's scan: the claim's retry time stands.
  if (outcome === "busy") return null;
  // A cut rescan carries on at the next tick or so in the normal mode; economy's floor still holds.
  if (outcome === "cut" && mode === "normal") {
    await deps.queue.scheduleRescan(s.user.uid, now + RESCAN_RESUME_MS);
    return s.user.uid;
  }
  const every = syncStateFor(s.outcome!.probe, now) === "active" ? RESCAN_ACTIVE_MS : RESCAN_IDLE_MS;
  await deps.queue.scheduleRescan(s.user.uid, now + Math.max(every, floorMs));
  return s.user.uid;
}

/** §7.11: the daily chores, when the last run is over 26 hours old, in after(). */
function maybeDaily(deps: TickDeps, dailyAt: number | null, now: number, after: (work: Promise<unknown>) => void): "started" | null {
  if (dailyAt !== null && now - dailyAt <= DAILY_STALE_MS) return null;
  const run = (async () => {
    const owner = await deps.queue.acquireAppLock("lock:daily", DAILY_LOCK_MS);
    if (!owner) return;
    await deps.dailyChores();
    await deps.queue.setAppMeta("daily_at", String(deps.now()));
    await deps.queue.releaseAppLock("lock:daily", owner);
  })().catch((e) => console.error(`[tick] daily chores: ${String(e)}`));
  after(run);
  return "started";
}

const stepReports = (served: Served[]): StepReport[] =>
  served.map((s) => ({
    uid: s.user.uid,
    outcome: s.outcome?.code ?? "pending",
    ...(s.outcome?.trigger ? { trigger: s.outcome.trigger } : {}),
    ...(s.outcome?.harvestedAt ? { added: s.outcome.added } : {}),
  }));

/** What the Zenbook hears: the admin's step in full, a friend's by its code alone. A trigger or a
 *  count is when that person listened, and the Zenbook keeps every reply in ping.log. */
const zenbookSteps = (served: Served[], reports: StepReport[]) =>
  reports.map((r, i) => (served[i].user.isAdmin ? r : { uid: r.uid, outcome: r.outcome }));

/** `GET /api/cron/sync`. */
export async function runTick(deps: TickDeps, authorization: string | null): Promise<TickReply> {
  const caller = deps.caller(authorization);
  if (!caller) return { status: 401, body: { ok: false, error: "forbidden" } };
  if (caller === "zenbook") return tick(deps, true, deps.after);
  // cron-job.org: the bare reply before any work, the tick and whatever it hands on after it
  // (security R14). Its reply is never anything else, so the tick's own answer is dropped.
  const later: Promise<unknown>[] = [];
  deps.after(
    tick(deps, false, (w) => later.push(w))
      .then(() => Promise.allSettled(later))
      .catch((e) => console.error(`[tick] ${String(e)}`)),
  );
  return { status: 200, body: { ok: true } };
}

async function tick(deps: TickDeps, zenbook: boolean, after: (work: Promise<unknown>) => void): Promise<TickReply> {
  const started = Date.now();
  const now = deps.now();
  const clock = () => now + (Date.now() - started);

  let alarm: OwnerAlarm | null = null;
  if (zenbook) {
    try {
      alarm = ownerAlarm(await deps.queue.readOwnerAlarm(now));
    } catch {
      // The store did not answer; the stamp below meets the same and ends the tick.
    }
  }
  const answer = (body: Record<string, unknown>): TickReply => {
    if (!zenbook) return { status: 200, body: { ok: true } };
    return alarm ? { status: 503, body: { ok: false, error: alarm } } : { status: 200, body: { ok: true, ...body } };
  };

  try {
    // Each pinger's own stamp rides along (tick_at:zenbook / tick_at:ext), for the health check.
    if (!(await deps.queue.stampTick(now, deps.config.stampWindowMs, zenbook ? "zenbook" : "ext"))) return answer({ skipped: "recent tick" });
  } catch (e) {
    console.error(`[tick] stamp: ${String(e).slice(0, 500)}`);
    return answer({ skipped: "store" });
  }
  // Lane 71796 (A3): the Zenbook's ping carries the waiting join requests home, `join` for Rem's
  // push and `robot` for the approver, each only above zero, on ticks that ran; read beside the
  // claim, and a failed read leaves them out.
  const waiting = zenbook ? deps.queue.countOpenRequests().catch(() => null) : Promise.resolve(null);
  const tick = randomUUID();
  let claim: Claim;
  try {
    claim = await deps.queue.claimDueUsers({ tick, now, signups: deps.config.signups });
  } catch (e) {
    console.error(`[tick] claim: ${String(e).slice(0, 500)}`);
    return answer({ skipped: "store" });
  }
  const daily = maybeDaily(deps, claim.dailyAt, now, after);

  const replyAt = started + deps.config.replyMs;
  const served = toServe(deps, claim);
  const extra: { rescan?: string } = {};
  const work = (async () => {
    // The open tab's fallback reads this stamp, not `tick_at`: a tick whose claim fails has
    // stamped already, so tabs reading the stamp never took over (71739 finding 6). Written
    // beside the steps, so a slow write delays none of them.
    const marked = deps.queue.setAppMeta("claim_at", String(now)).catch((e) => console.error(`[tick] claim_at: ${String(e)}`));
    await serve(deps, claim, served, tick, now, clock, false);
    if (replyAt - Date.now() >= deps.config.rescanMinLeftMs) {
      const uid = await maybeRescan(deps, claim, served, now, replyAt).catch((e) => {
        console.error(`[tick] rescan: ${String(e)}`);
        return null;
      });
      if (uid) extra.rescan = uid;
    }
    deps.countTick?.({
      steps: served.filter((s) => s.outcome).length,
      harvests: served.filter((s) => s.outcome?.trigger).length,
      rescans: extra.rescan ? 1 : 0,
    });
    await marked;
  })();
  const done = await withDeadline(work.then(() => true), replyAt, () => false);
  if (!done) after(work);

  // §5.3: two or more users, or the admin, failing to decrypt in this tick, too.
  const decrypts = served.filter((s) => s.outcome?.code === "decrypt");
  if (decrypts.length >= 2 || decrypts.some((s) => s.user.isAdmin)) alarm ??= "decrypt";
  const steps = stepReports(served);
  // A friend's rescan is named nowhere either: its cadence says whether they were active.
  const rescan = served.some((s) => s.user.isAdmin && s.user.uid === extra.rescan) ? extra : {};
  const w = await waiting;
  const counts = { ...(w && w.join > 0 ? { join: w.join } : {}), ...(w && w.robot > 0 ? { robot: w.robot } : {}) };
  return {
    ...answer({ steps: zenbookSteps(served, steps), ...rescan, ...(daily ? { daily } : {}), ...(done ? {} : { after: true }), ...counts }),
    detail: { steps, ...extra },
  };
}

/** `/api/sync` (§7.6): the same step under the same lease, for the signed-in user only. A load or a
 *  return to the tab (`load`) harvests a change the brake held back, at least 60 s after the last
 *  harvest; the tab's own 2-minute timer runs a step only when no tick's claim has answered in 5
 *  minutes (`claim_at`), so an open app keeps capturing when both pingers are down or every tick
 *  fails at its claim. */
export async function runOpenApp(
  deps: TickDeps,
  o: { uid: Uid; load: boolean },
): Promise<{ ran: boolean; outcome?: StepCode; trigger?: HarvestTrigger | null; reason?: string }> {
  const started = Date.now();
  const now = deps.now();
  // The tab is open: the cron's steps harvest this user's track changes at once while it is
  // (harvest-policy.ts WATCHED_MS). A failed stamp only batches them, so it does not fail the ping.
  await deps.queue.stampTab(o.uid, now).catch((e) => console.error("[sync] tab stamp failed", e));
  if (!o.load) {
    const at = Number(await deps.queue.getAppMeta("claim_at")) || 0;
    if (now - at < TAB_TAKES_OVER_MS) return { ran: false, reason: "cron" };
  }
  const tick = `tab:${randomUUID()}`;
  const claim = await deps.queue.claimUser({ uid: o.uid, tick, now, dueOnly: !o.load, signups: deps.config.signups });
  if (claim.users.length !== 1 || claim.users[0].uid !== o.uid) return { ran: false, reason: "busy" };
  // The claim rides the retrying store client (3 attempts of 15 s) and its 50 s lease counts from
  // `now`. One that lands this late leaves less of it than a 15 s step and its release need, and
  // a cron tick could claim the user mid-step (71739 finding 5): hand the lease back untouched.
  const u = claim.users[0];
  if (Date.now() - started > TAB_CLAIM_LATE_MS) {
    const same: Release = { state: u.state as Release["state"], nextProbeAt: u.nextProbeAt, failures: u.failures, lastError: u.lastError, lastOkAt: null, lastHarvestAt: null };
    await deps.queue.releaseLease(u.uid, tick, now + (Date.now() - started), same).catch(() => {});
    return { ran: false, reason: "busy" };
  }
  const served = toServe(deps, claim);
  await serve(deps, claim, served, tick, now, () => now + (Date.now() - started), o.load);
  return { ran: true, outcome: served[0].outcome?.code, trigger: served[0].outcome?.trigger ?? null };
}

/** How long after a bucket's stored cooldown runs out its calls still take turns. The client caps
 *  a ban's cooldown at 30 minutes (client.ts PERSIST_COOLDOWN_CAP_MS), so a lapse may come with
 *  the ban still on. */
const REPROBE_MS = 30 * 60_000;
const CLOSED_TURN: Turn = { go: false, run: (call) => call(), pass: () => {} };

/** One call at a time at a bucket whose cooldown lapsed in the last REPROBE_MS (71739 finding 7).
 *  Every step reads the claim's one snapshot and they run together, and the client's in-process
 *  ban stops only the sends that start after the first 429 has come back, so each claimed step
 *  drew a refusal. Now the first step to reach the bucket sends alone; the rest wait for its
 *  answer, leave the bucket alone for this tick if it was a 429 (as the next tick's view would),
 *  and call if it was anything else. Only that one bit passes between the steps. */
function reprobeTurns(cooldowns: Record<string, number>, now: number): StepView["turn"] {
  const lapsed = (b: TurnBucket) => {
    const until = cooldowns[b];
    return until !== undefined && until <= now && now - until < REPROBE_MS;
  };
  const first = new Map<TurnBucket, Promise<boolean>>();
  return async (bucket) => {
    if (!lapsed(bucket)) return OPEN_TURN;
    const ahead = first.get(bucket);
    if (ahead) return (await ahead) ? OPEN_TURN : CLOSED_TURN;
    let answered!: (callsGo: boolean) => void;
    first.set(bucket, new Promise<boolean>((r) => (answered = r)));
    return {
      go: true,
      run: async (call) => {
        try {
          const v = await call();
          answered(true);
          return v;
        } catch (e) {
          answered(!(e instanceof SpotifyError && e.status === 429));
          throw e;
        }
      },
      pass: () => answered(true),
    };
  };
}
