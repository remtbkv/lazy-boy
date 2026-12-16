import "server-only";
import { afterResponse } from "@/lib/after-response";
import { monthSpan } from "@/lib/budget/budget";
import { ledgerAdd, ledgerDayModeledTotal, ledgerSet } from "@/lib/db";
import { USAGE_CHECK_ROWS, residualVerdict } from "@/lib/read-costs";

// LIVE again since 2026-10-16, when the app's data moved to Turso `lazyboy`
// (docs/STORE_MIGRATION.md; docs/READ_QUOTA.md, "Status, 2026-10-16"): the pace check below
// watches the org counter that blocks that database. From 2026-08-08 to 2026-10-16 it was
// DORMANT, and deliberately still wired: production's store was a self-hosted sqld on the
// Zenbook (docs/quota-forensic/BRIDGE.md) which meters nothing, so the pace check watched a
// Turso database the app no longer read or wrote. It stayed because it is the guard a fallback
// to Turso would need on its first day, and because its second half — the reconciliation — is
// what writes the platform total and the residual into the read-cost ledger that /usage
// renders. Only the pace half was dormant; the ledger stayed live. The reconciliation records
// `_platform_error` each day until its parser matches the usage endpoint's shape
// (docs/READ_QUOTA.md, "The reconciliation").
// [Dec 12, 2026: the parser fix landed on local main as 2b65faef (lane 70563, Dec 11) and reads the captured body (tests/usage-check-parse.test.ts); that landing did not deploy it.]
//
// The quota guard. Twice in one week a metered Turso dimension was discovered at 86% by
// accident (syncs on Aug 3, rows read on Aug 6, both from a dashboard visit) — this route
// is the standing mechanism that replaces that luck. It reads the org's real usage from
// Turso's platform API — the same counter that blocks the database, not a self-maintained
// model of it — and fails the request when any dimension is ahead of its month line. A
// daily cron-job.org job calls it with failure notifications on, so a breach lands in
// Rem's inbox while there is still headroom.
//
// Needs in the environment:
//   TURSO_PLATFORM_TOKEN  a platform API token (dashboard → Account → API Tokens, or
//                         `turso auth api-tokens mint`). NOT the database auth token.
//   TURSO_ORG             the organization slug the database lives in.
// Unconfigured or unreachable = HTTP 500, deliberately: a guard that silently skips is
// the exact failure mode it exists to kill.
//
// Free-plan monthly limits (docs.turso.tech/help/usage-and-billing, verified 2026-08-06).
// If the plan changes, change these — the response names each limit so a stale value is
// visible in the email.
const LIMITS: Record<string, number> = {
  rows_read: 500_000_000,
  rows_written: 10_000_000,
  bytes_synced: 3 * 1024 ** 3,
  storage_bytes: 5 * 1024 ** 3,
};
// A dimension breaches when its used fraction reaches or exceeds the elapsed fraction of the month
// (storage_bytes: the share of the month's days begun, see runUsageCheck)
// times this allowance (burning faster than 1.5× the even pace), or 90% absolute. The
// trip test overrides allowance via ?allowance= so the breach path is provable on demand.
const DEFAULT_ALLOWANCE = 1.5;
const ABSOLUTE_CEILING = 0.9;
/** The least of the month the line counts as elapsed (budget.ts's projection floor). */
const MIN_ELAPSED_MS = 60 * 60 * 1000;

// The database whose per-day usage is reconciled. Named rather than derived from
// TURSO_DATABASE_URL so a URL format change can't silently point the reconciliation at
// nothing; override only if the database is renamed.
const DATABASE_NAME = process.env.TURSO_DATABASE_NAME || "lazy-boy";
// The platform API hung for over 20 minutes on 2026-08-08. Whatever it does, it does not get
// to hold the guard open — a reconciliation that can't complete is recorded and skipped.
const PLATFORM_TIMEOUT_MS = 15_000;

function utcDay(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

/** One UTC day's real rows_read for this database, from Turso's windowed usage endpoint.
 *
 *  SWAPPABLE ON PURPOSE — this is the one part of the reconciliation we cannot verify
 *  locally, and the windowed endpoint is unproven: production reads are quota-blocked as this
 *  ships, and the same API hung for 20+ minutes the night before. If it turns out to be
 *  unreliable (or to report a window that doesn't line up with the quota's own day), the
 *  replacement is a different STRATEGY behind this same signature: snapshot the org's
 *  month-to-date total every day and difference consecutive snapshots. Nothing outside this
 *  function knows which one is in use.
 *
 *  Returns null on any failure — a hang, an error status, or a body without the field. The
 *  caller records that and does NOT alarm: "the API was down" is not evidence of a leak. */
async function fetchPlatformDayUsage(
  day: string,
  org: string,
  token: string,
): Promise<number | null> {
  const from = `${day}T00:00:00Z`;
  const to = `${utcDay(Date.parse(`${day}T00:00:00Z`) + 86_400_000)}T00:00:00Z`;
  try {
    const res = await fetch(
      `https://api.turso.tech/v1/organizations/${org}/databases/${DATABASE_NAME}/usage` +
        `?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
      {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
        signal: AbortSignal.timeout(PLATFORM_TIMEOUT_MS),
      },
    );
    if (!res.ok) return null;
    // The shape the endpoint returned on 2026-10-16 (tests/fixtures/turso-db-usage-2026-10-16.json):
    // the sum at the top level as `total`, the same figure as `database.usage`, and
    // `database.instances` as an array of {uuid, usage}. Turso's published schema puts the
    // total at `database.total` instead, so that is read too.
    const body = (await res.json()) as {
      total?: Record<string, number>;
      database?: {
        total?: Record<string, number>;
        usage?: Record<string, number>;
        instances?: { uuid?: string; usage?: Record<string, number> }[];
      };
    };
    // Prefer a pre-summed total; fall back to summing the per-instance figures, which is
    // what the shape degrades to when a database has been migrated between instances (this
    // one was, on 2026-08-06 — the old instance's counters are frozen and still listed).
    for (const total of [body.total, body.database?.total, body.database?.usage]) {
      if (typeof total?.rows_read === "number") return total.rows_read;
    }
    const instances = body.database?.instances;
    if (Array.isArray(instances)) {
      let sum = 0;
      let seen = false;
      for (const v of instances) {
        if (typeof v?.usage?.rows_read === "number") {
          sum += v.usage.rows_read;
          seen = true;
        }
      }
      if (seen) return sum;
    }
    return null;
  } catch {
    return null;
  }
}

/** The organization's month-to-date usage from Turso's platform API (`rows_read`,
 *  `rows_written`, ...): the read the pace check below makes, and the one the daily budget
 *  chore imports (src/lib/budget/daily.ts). Throws when unconfigured, unreachable or refused,
 *  or when a 200 body has no `organization.usage` or no numeric `rows_read` in it. */
export async function fetchOrgUsage(): Promise<Record<string, number>> {
  const token = process.env.TURSO_PLATFORM_TOKEN;
  const org = process.env.TURSO_ORG;
  if (!token || !org) throw new Error("unconfigured: TURSO_PLATFORM_TOKEN / TURSO_ORG missing");
  const res = await fetch(`https://api.turso.tech/v1/organizations/${org}/usage`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: "no-store",
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`platform API ${res.status}`);
  const body = (await res.json()) as {
    organization?: { usage?: Record<string, number> };
  };
  const usage = body.organization?.usage;
  // A 200 without the field is not zero usage: read as `{}` it would pass the pace check and
  // mark Turso's pace green in /api/cron/health (finding 70121-1).
  if (typeof usage !== "object" || usage === null) {
    throw new Error("platform API 200 without organization.usage");
  }
  // Nor is a usage without rows_read (`{}`, an array, renamed keys): runUsageCheck would read
  // each dimension as 0 and mark the pace green the same way (finding 70143-1).
  if (!Number.isFinite((usage as Record<string, unknown>).rows_read)) {
    throw new Error("platform API 200 without a numeric organization.usage.rows_read");
  }
  return usage;
}

export type UsageCheckResult = { status: number; body: Record<string, unknown> };

/** The pace check and the reconciliation, as the route's status + JSON body. `allowance`
 *  overrides the pace multiplier (the route's ?allowance=, for the trip test). Called by
 *  /api/cron/usage-check, which turns a 500 into an alarm for its external caller, and by
 *  /api/cron/daily, which only records it (it notifies nobody). */
export async function runUsageCheck(allowance = DEFAULT_ALLOWANCE): Promise<UsageCheckResult> {
  const token = process.env.TURSO_PLATFORM_TOKEN;
  const org = process.env.TURSO_ORG;
  if (!token || !org) {
    return {
      status: 500,
      body: { ok: false, error: "unconfigured: TURSO_PLATFORM_TOKEN / TURSO_ORG missing" },
    };
  }
  let usage: Record<string, number>;
  try {
    usage = await fetchOrgUsage();
  } catch (e) {
    return {
      status: 500,
      body: { ok: false, error: e instanceof Error ? e.message : "usage fetch failed" },
    };
  }
  // Turso quotas reset on the calendar month (UTC). The line is the elapsed share of the
  // month's time, floored at an hour as budget.ts's projection is, so 00:00 on the 1st is not
  // a line of 0 that every dimension crosses (finding 8025-2).
  const nowMs = Date.now();
  const { start, end } = monthSpan(nowMs);
  const monthFrac = Math.max(nowMs - start, MIN_ELAPSED_MS) / (end - start);
  // storage_bytes is a level, not a counter that resets on the 1st, and keeps the whole-day
  // line it had: on the elapsed line, data stored above 1.8% of 5 GiB would read as a breach
  // at 09:00 on the 1st. Whether storage is paced at all is Rem's open question (lane 8075).
  const now = new Date(nowMs);
  const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  const storageFrac = now.getUTCDate() / daysInMonth;

  const dims = Object.entries(LIMITS).map(([key, limit]) => {
    const used = Number(usage[key]) || 0;
    const frac = used / limit;
    const line = key === "storage_bytes" ? storageFrac : monthFrac;
    return {
      key,
      used,
      limit,
      frac: Number(frac.toFixed(4)),
      breach: frac >= Math.min(line * allowance, ABSOLUTE_CEILING),
    };
  });
  const breached = dims.filter((d) => d.breach).map((d) => d.key);

  // ── Reconciliation: the model against the meter ────────────────────────────────────────
  // The pace check above answers "am I burning too fast"; it cannot answer "on what". That
  // is what the ledger is for. Yesterday is the last CLOSED UTC day — reconciling today
  // would diff a partial ledger against a partial counter and produce noise. Both sides are
  // written back into the ledger so /usage shows the model, the meter and the gap together.
  const reconcileDay = utcDay(Date.now() - 86_400_000);
  const platformRows = await fetchPlatformDayUsage(reconcileDay, org, token);
  let reconcile: Record<string, unknown>;
  let residualAlarm = false;
  if (platformRows === null) {
    // Recorded, not alarmed: an unreachable platform API is a gap in the instrument, and
    // paging Rem for it would train him to ignore the one email that matters.
    await ledgerSet(reconcileDay, "_platform_error", 0);
    reconcile = { day: reconcileDay, error: "platform day usage unavailable" };
  } else {
    // The ledger lives on the telemetry store, and its read is the one ledger call that
    // rejects. The pace verdict above is already known; an unreadable ledger is a gap in the
    // instrument like an unreachable platform API, recorded in the answer and not alarmed
    // (finding 70117-4). No ledger row: the store that failed the read is where it would go.
    const modeled = await ledgerDayModeledTotal(reconcileDay).catch(() => null);
    if (modeled === null) {
      reconcile = { day: reconcileDay, platformRows, error: "ledger unavailable" };
    } else {
      const verdict = residualVerdict(platformRows, modeled);
      await ledgerSet(reconcileDay, "_platform_total", platformRows);
      await ledgerSet(reconcileDay, "_residual", verdict.residual);
      residualAlarm = verdict.alarm;
      reconcile = {
        day: reconcileDay,
        platformRows,
        modeledRows: modeled,
        residual: verdict.residual,
        threshold: verdict.threshold,
        alarm: verdict.alarm,
      };
    }
  }
  afterResponse(() => ledgerAdd("usage_check", USAGE_CHECK_ROWS));

  const ok = breached.length === 0 && !residualAlarm;
  return {
    status: ok ? 200 : 500,
    body: {
      ok,
      monthFrac: Number(monthFrac.toFixed(4)),
      allowance,
      breached,
      dims,
      reconcile,
    },
  };
}
