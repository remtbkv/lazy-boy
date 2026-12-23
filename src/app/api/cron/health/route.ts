// The hourly health check (docs/multi-user/PLAN.md §7.10): a cron-job.org job with failure
// e-mail calls this; a 500 is the e-mail. The reply carries reasons and the names of checks
// not yet measurable, never anything about anyone's listening (cron-job.org keeps bodies).
// From Phase 4a it also reads the app database (events not yet reported, each e-mailed once, and
// the users stuck in a state someone must act on) and records every red verdict it answers, with
// its time and reasons, in `app_meta` (`health_red:<ms>`), which is how lanes 28 and 29 prove the
// planted probe's alarm went out.
import { deleteAppMeta, readHealth, recordHealthRed, setAppMetaIfAbsent } from "@/lib/app-db";
import { readCapture } from "@/lib/capture-read";
import { getBudgetMode, readBudgetDay, readMeter } from "@/lib/db";
import { worstMode } from "@/lib/budget/budget";
import { isMode } from "@/lib/budget/modes";
import { cronCaller } from "@/lib/cron-auth";
import { DAILY_STALE_MS, healthVerdict, isolationCount } from "@/lib/health";
import { adminStore } from "@/lib/identity-read";
import { blobsOffFirstKey } from "@/lib/token-keys";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (!cronCaller(req.headers.get("authorization"))) {
    return Response.json({ ok: false, error: "forbidden" }, { status: 401 });
  }
  const now = Date.now();
  let capture: Awaited<ReturnType<typeof readCapture>>;
  let marks;
  let app: Awaited<ReturnType<typeof readHealth>>;
  try {
    // The admin's database, as his users row names it (multi-user Phase 2); none is a store failure.
    const store = await adminStore();
    if (!store) {
      await recordHealthRed(now, ["store"]).catch(() => {});
      return Response.json({ ok: false, reasons: ["store"] }, { status: 500 });
    }
    // The capture read also carries the recently-played cooldown (one identity-row statement).
    [capture, marks, app] = await Promise.all([
      readCapture(store.uid, now),
      store.getHealthMarks(),
      readHealth(now),
    ]);
  } catch {
    // A store did not answer: that is itself a reason to wake Rem.
    await recordHealthRed(now, ["store"]).catch(() => {});
    return Response.json({ ok: false, reasons: ["store"] }, { status: 500 });
  }

  // Isolation events are the app database's `events` rows no check has reported (§6.5), read and
  // marked by readHealth in one batch, so each e-mails once; isolation.ts awaits each row where it
  // is raised, so telemetry being down loses none. The daily chores stamp `app_meta.daily_at` when
  // they finish, whether the daily route or a tick ran them; never stamped yet = not measurable.
  const dailyAt = app.dailyAt ?? 0;
  // Turso's pace, as the daily chores last measured it: older than the chores' own window
  // is no verdict at all.
  // A mark that stopped moving for two days is red in the verdict (71806-F5).
  let quotaAhead: boolean | null = null;
  let quotaPaceAgeMs: number | undefined;
  try {
    const pace = marks.quota_pace ? (JSON.parse(marks.quota_pace) as { at: number; ahead: boolean }) : null;
    if (pace && Number.isFinite(pace.at)) quotaPaceAgeMs = now - pace.at;
    if (pace && now - pace.at <= DAILY_STALE_MS) quotaAhead = pace.ahead === true;
  } catch {
    /* unreadable: unchecked */
  }
  // The daily convention check's last result (db.ts checkPlayedAtConvention), the same window.
  let conventionInverted: boolean | null = null;
  try {
    const mark = marks.played_at_convention ? (JSON.parse(marks.played_at_convention) as { at: string; inverted: boolean }) : null;
    if (mark && now - Date.parse(mark.at) <= DAILY_STALE_MS) conventionInverted = mark.inverted === true;
  } catch {
    /* unreadable: unchecked */
  }

  // The budget (lib/budget/): the stored mode, uncached, and the daily record's modes, the worst
  // of them (the chores write the record before the mode, so a failed mode write leaves only the
  // record saying economy); the meter's last write, any day. With one source unreadable, the
  // other's normal is no verdict: the unread one may say economy (finding 71084-3). The token blobs
  // still under a key other than the first (a rotation the daily chore has not finished, 71736 F5).
  const [storedMode, record, meter, offFirstKey] = await Promise.all([
    getBudgetMode(0).catch(() => undefined),
    readBudgetDay().catch(() => null),
    readMeter(new Date().toISOString().slice(0, 10)).catch(() => null),
    blobsOffFirstKey().catch(() => null),
  ]);
  const modes = [storedMode, ...(record ?? []).map((r) => r.mode)].filter(isMode);
  const worst = modes.length ? worstMode(modes) : null;
  const budgetMode = worst === "normal" && (storedMode === undefined || record === null) ? null : worst;

  // cronCaller tests CRON_SECRET first, so CRON_SECRET_EXT set to the same value opens every
  // cron route to cron-job.org (finding 71017-1). Named only: neither secret leaves the process.
  const zen = process.env.CRON_SECRET;
  const cronSecretsEqual = !!zen && zen === process.env.CRON_SECRET_EXT;

  // The telemetry store unreachable (finding 71806-F3): the first check whose meter read fails
  // marks the time, the first that answers clears it, so a Zenbook off for hours turns red instead
  // of listing `meter` unchecked under a 200. A mark write that fails is retried next hour.
  let telemetryDownMs = 0;
  if (meter && app.telemetryDownSince !== null) {
    await deleteAppMeta("telemetry_down_since").catch((e) => console.error(`[health] telemetry mark not cleared: ${String(e)}`));
  } else if (!meter) {
    if (app.telemetryDownSince === null) await setAppMetaIfAbsent("telemetry_down_since", String(now)).catch(() => {});
    else telemetryDownMs = now - app.telemetryDownSince;
  }

  const v = healthVerdict({
    cronSecretsEqual,
    isolationEvents: isolationCount(app.app),
    ownerCapture: capture.health,
    rpCooldownLeftMs: capture.rpCooldownUntil - now,
    dailyAgeMs: dailyAt ? now - dailyAt : null,
    failedChores: app.failedChores,
    quotaAhead,
    conventionInverted,
    quotaPaceAgeMs,
    budgetMode,
    meterAgeMs: meter ? (meter.lastAt === null ? Number.POSITIVE_INFINITY : now - meter.lastAt) : null,
    offFirstKey,
    pingerAgeMs: {
      zenbook: app.pingers.zenbook === null ? null : now - app.pingers.zenbook,
      ext: app.pingers.ext === null ? null : now - app.pingers.ext,
    },
    telemetryDownMs,
    app: app.app,
  });
  if (!v.ok) await recordHealthRed(now, v.reasons).catch((e) => console.error(`[health] red verdict not recorded: ${String(e)}`));
  return Response.json(v, { status: v.ok ? 200 : 500 });
}
