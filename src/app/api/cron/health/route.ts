// The hourly health check (docs/multi-user/PLAN.md §7.10): a cron-job.org job with failure
// e-mail calls this; a 500 is the e-mail. The reply carries reasons and the names of checks
// not yet measurable, never anything about anyone's listening (cron-job.org keeps bodies).
import { forUser, getBudgetMode, isolationEventsAfter, readBudgetDay, readMeter } from "@/lib/db";
import { worstMode } from "@/lib/budget/budget";
import { isMode } from "@/lib/budget/modes";
import { cronCaller } from "@/lib/cron-auth";
import { DAILY_STALE_MS, healthVerdict } from "@/lib/health";
import { phase1Owner } from "@/lib/identity";

export const dynamic = "force-dynamic";

// An isolation event older than this and never reported is past saving as news; the bound
// keeps the hourly read to two days of telemetry rows on its ts index.
const ISOLATION_LOOKBACK_MS = 48 * 3_600_000;

// An event's ts is stamped before its insert commits (db.ts recordClientMetrics: `const now =
// Date.now();`, then `await client.batch(`), on its own instance's clock, so an event can commit
// after a newer one was reported with a ts behind the mark (finding 71084-2). The read reaches
// this far behind the mark and counts by row id (client_metrics.id is AUTOINCREMENT, so a row
// committed later has a higher id): such an event is reported once, a reported one never again.
// The telemetry batch is one attempt under a 4 s timeout (store-fetch.ts), but the store can
// still commit a batch whose request timed out, and instance clocks drift; 60 s covers both
// with room, for a few more rows read per check.
const ISOLATION_COMMIT_MARGIN_MS = 60_000;

// The mark: {"ts","id"}, the newest ts and the highest row id among the events the last
// reporting check counted. A mark written before the id was
// kept (a bare ts) has no id and is read strictly after its ts, as it was then.
function isolationMark(v: string | null): { ts: string | null; id: number | null } {
  if (!v) return { ts: null, id: null };
  try {
    const m = JSON.parse(v) as { ts?: unknown; id?: unknown };
    if (typeof m.ts === "string" && Number.isFinite(Date.parse(m.ts)) && typeof m.id === "number") {
      return { ts: m.ts, id: m.id };
    }
  } catch {
    /* a bare ts */
  }
  return { ts: v, id: null };
}

export async function GET(req: Request) {
  if (!cronCaller(req.headers.get("authorization"))) {
    return Response.json({ ok: false, error: "forbidden" }, { status: 401 });
  }
  const owner = phase1Owner();
  if (!owner) return Response.json({ ok: false, reasons: ["store"] }, { status: 500 });
  const store = forUser(owner);
  let ownerCapture = null;
  let marks;
  try {
    [ownerCapture, marks] = await Promise.all([store.getCaptureHealth(), store.getHealthMarks()]);
  } catch {
    // The store did not answer: that is itself a reason to wake Rem.
    return Response.json({ ok: false, reasons: ["store"] }, { status: 500 });
  }

  // Isolation events since the last one a check reported, by row id, one committed late within
  // the margin included (each e-mails once, or again on each check until the mark write
  // succeeds or the event is 48 hours old, §7.10). The telemetry
  // store being down makes the count unmeasurable, not zero.
  const floor = new Date(Date.now() - ISOLATION_LOOKBACK_MS).toISOString();
  const mark = isolationMark(marks.isolation_seen);
  const from =
    mark.ts !== null && mark.id !== null
      ? new Date(Date.parse(mark.ts) - ISOLATION_COMMIT_MARGIN_MS).toISOString()
      : mark.ts;
  const seen = from && from > floor ? from : floor;
  const events = await isolationEventsAfter(seen, mark.id ?? 0).catch(() => null);
  if (events && events.count > 0 && events.newest && events.lastId !== null) {
    await store
      .setHealthMark("isolation_seen", JSON.stringify({ ts: events.newest, id: events.lastId }))
      .catch(() => {});
  }

  // The daily chores stamp `daily_at` when they finish; never stamped yet = not measurable.
  const dailyAt = Number(marks.daily_at) || 0;
  // Turso's pace, as the daily chores last measured it: older than the chores' own window
  // is no verdict at all.
  let quotaAhead: boolean | null = null;
  try {
    const pace = marks.quota_pace ? (JSON.parse(marks.quota_pace) as { at: number; ahead: boolean }) : null;
    if (pace && Date.now() - pace.at <= DAILY_STALE_MS) quotaAhead = pace.ahead === true;
  } catch {
    /* unreadable: unchecked */
  }

  // The budget (lib/budget/): the stored mode, uncached, and the daily record's modes, the worst
  // of them (the chores write the record before the mode, so a failed mode write leaves only the
  // record saying economy); the meter's last write, any day. With one source unreadable, the
  // other's normal is no verdict: the unread one may say economy (finding 71084-3).
  const [storedMode, record, meter] = await Promise.all([
    getBudgetMode(0).catch(() => undefined),
    readBudgetDay().catch(() => null),
    readMeter(new Date().toISOString().slice(0, 10)).catch(() => null),
  ]);
  const modes = [storedMode, ...(record ?? []).map((r) => r.mode)].filter(isMode);
  const worst = modes.length ? worstMode(modes) : null;
  const budgetMode = worst === "normal" && (storedMode === undefined || record === null) ? null : worst;

  // cronCaller tests CRON_SECRET first, so CRON_SECRET_EXT set to the same value opens every
  // cron route to cron-job.org (finding 71017-1). Named only: neither secret leaves the process.
  const zen = process.env.CRON_SECRET;
  const cronSecretsEqual = !!zen && zen === process.env.CRON_SECRET_EXT;

  const v = healthVerdict({
    cronSecretsEqual,
    isolationEvents: events ? events.count : null,
    ownerCapture,
    dailyAgeMs: dailyAt ? Date.now() - dailyAt : null,
    quotaAhead,
    budgetMode,
    meterAgeMs: meter ? (meter.lastAt === null ? Number.POSITIVE_INFINITY : Date.now() - meter.lastAt) : null,
  });
  return Response.json(v, { status: v.ok ? 200 : 500 });
}
