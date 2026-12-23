// The CPU meter on the request path (docs/multi-user/CAPACITY.md §6). Vercel's Active CPU, the
// one Hobby limit no API reports, is what this measures: each function invocation's process CPU
// (process.cpuUsage(), user + system), wall time and, where the route reports them, response
// bytes, keyed by (UTC day, route, user or "-") and summed in meter.ts until a flush.
//
// The hooks sit at the two choke points every metered request passes, not in each route:
// requireUser() (require-user.ts: every page, gated route and server action) and the cron
// secret check (cron-auth.ts: every /api/cron/* route); /api/build, which every open tab calls
// every ~5 minutes, meters itself. Not metered: Auth.js's own routes, /login and the legal
// pages, which pass neither; CAPACITY counts them as ~10 ms each.
// A request's own row starts its clock where the hook runs; the CPU before it, and theirs, lands
// in "(unattributed)" (below), so their invocations are uncounted but not their CPU.
//
// Under Fluid compute one instance serves overlapping requests, and process CPU cannot be split
// between them: each counts all the CPU spent while it ran, so overlap is counted twice. That
// errs high, the safe side for a budget. The process's CPU before its first metered request
// (module load, the cold start nothing on Hobby reports) is its own row, `(boot)`.
//
// The route name and the one-record-per-request rule come from the request scope Next runs every
// request inside (workAsyncStorage, the same store after() reads): its `route` is the app path
// ("/api/now-playing", "/home"), and the (app) layout and its page, which both gate, share it.
// That module is Next-internal; outside a request (tests, scripts) or if a Next upgrade moves
// it, the meter records nothing, and the health check turns red when it has written nothing for
// six hours (health.ts). The flush runs in after(), never on a user's awaited path.
import "server-only";
import { after } from "next/server";
import { workAsyncStorage } from "next/dist/server/app-render/work-async-storage.external";
import { actionAsyncStorage } from "next/dist/server/app-render/action-async-storage.external";
import { meterFlush } from "@/lib/db";
import { MeterAggregate } from "@/lib/budget/meter";
import { returnTelemetry, setTelemetryHold, takeTelemetry } from "@/lib/budget/telemetry-queue";

export type MeterStart = { cpu: NodeJS.CpuUsage; at: number };
/** `later`: the work the request handed to meteredAfter, and whether each has settled; `afterRow`
 *  the row that work's CPU lands in once the request's own record has closed. */
type Open = {
  route: string;
  uid: string;
  start: MeterStart;
  bytes: number;
  later?: { settled: boolean }[];
  afterRow?: Open;
  /** Set once the request's own record is written. */
  closed?: boolean;
};

// One per process, on globalThis: Next bundles route handlers and pages separately, and each
// bundle gets its own copy of this module, so module-level state would mean one aggregate per
// bundle and a second "(boot)" row, re-counting all the process's CPU so far, the first time a
// page ran after a route (seen on a local `next start`, Oct 16).
//
// `bookedUs` is how much of the process's CPU (process.cpuUsage()'s running total) some row
// already holds, and `inflight` the requests metered but not yet finished. Each finish tops the
// rows up to the process's own total as "(unattributed)": CPU no request's window held. The
// largest part was after() work, which starts beside the meter's own after() and so after its
// reading (cron-job.org's tick, background scans); work handed on through meteredAfter (the
// tick's, since lane 71734 R0) now has its own `<route> (after)` row, so what stays here is
// other after() work, routes no gate meters and work between requests. The top-up stops where the oldest in-flight request began, whose own record will
// hold what follows; so the rows never hold less than the process spent, and the top-up never
// counts a microsecond a request's record also counts.
// `starting` holds the readings hooks took whose request is not metered yet: requireUser takes
// its reading before `await auth()`, so a request's window opens before it joins `inflight`.
// The top-up also stops at the oldest of these, and `(boot)` ends at it, so neither counts CPU
// after a hook's reading (lane 71034, findings 70987-1 and -2). A reading leaves the set when
// its request is metered, when its gate releases it (auth() threw: no record will hold it), or
// once older than a function may run.
//
// `trailing` is set while one finish holds the trailing flush (below) for counts not yet due.
type MeterGlobals = {
  __lbMeter?: {
    meter: MeterAggregate;
    open: WeakMap<object, Open>;
    booted: boolean;
    bookedUs: number;
    inflight: Set<Open>;
    starting: Set<MeterStart>;
    trailing: boolean;
  };
};
const g = globalThis as unknown as MeterGlobals;
const shared = (g.__lbMeter ??= {
  meter: new MeterAggregate(),
  open: new WeakMap(),
  booted: false,
  bookedUs: 0,
  inflight: new Set(),
  starting: new Set(),
  trailing: false,
});
// A dev server's hot reload keeps the object an older copy of this module made, before `starting`.
shared.starting ??= new Set();
/** This process's counts since its last flush. */
export const appMeter = shared.meter;
// Per in-flight request, keyed by Next's request scope object (gone with the request).
const open = shared.open;

const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);
const cpuTotal = (c: NodeJS.CpuUsage) => c.user + c.system;
/** Vercel Hobby's longest function run (CAPACITY §2.2). */
const MAX_FUNCTION_MS = 300_000;

/** The clock reading a hook takes first, before the gate's own work. */
export function meterStart(): MeterStart {
  const start = { cpu: process.cpuUsage(), at: performance.now() };
  shared.starting.add(start);
  return start;
}

/** A reading whose request will not be metered (its gate threw): stop holding the top-up back. */
export function meterRelease(start: MeterStart): void {
  shared.starting.delete(start);
}

function requestScope(): { route: string; isStaticGeneration: boolean } | undefined {
  try {
    return workAsyncStorage.getStore();
  } catch {
    return undefined;
  }
}

/** Meter the request this runs in, once however many gates it passes; a later call can name
 *  the user an earlier one did not know. Never throws. */
export function meterRequest(start: MeterStart, uid: string | null): void {
  try {
    shared.starting.delete(start);
    const scope = requestScope();
    // A build-time prerender is not an invocation.
    if (!scope || scope.isStaticGeneration) return;
    const cur = open.get(scope);
    if (cur) {
      if (cur.uid === "-" && uid) cur.uid = uid;
      return;
    }
    if (!shared.booted) {
      shared.booted = true;
      // Up to the earliest hook's reading, which may belong to a request still awaiting auth().
      let bootUs = cpuTotal(start.cpu);
      for (const s of shared.starting) bootUs = Math.min(bootUs, cpuTotal(s.cpu));
      appMeter.record({
        day: utcDay(Date.now()),
        route: "(boot)",
        uid: "-",
        invocations: 0,
        cpuUs: bootUs,
        wallMs: 0,
        bytes: 0,
      });
      shared.bookedUs = Math.max(shared.bookedUs, bootUs);
    }
    const action = actionAsyncStorage.getStore()?.isAction === true;
    const rec: Open = { route: action ? `${scope.route} (action)` : scope.route, uid: uid ?? "-", start, bytes: 0 };
    // after() first: a record no finish will close must not hold telemetry rows (R2).
    after(() => finish(rec));
    open.set(scope, rec);
    shared.inflight.add(rec);
  } catch {
    /* the meter never costs a request */
  }
}

/** A route's response body, counted toward Fast Origin Transfer as it goes out. UTF-8 bytes of
 *  the uncompressed body: if Vercel counts the compressed transfer, this errs high. */
export function meteredBody(body: string): string {
  try {
    const scope = requestScope();
    const rec = scope && open.get(scope);
    if (rec) rec.bytes += Buffer.byteLength(body);
  } catch {
    /* uncounted */
  }
  return body;
}

/** after() for work a metered request hands on (the cron tick, the daily chores): the CPU that
 *  work spends once the request's own record has closed lands in `<route> (after)` (lane 71734
 *  R0), not in "(unattributed)", where cron-job.org's whole tick used to go. Outside a metered
 *  request it is plain after(). Never throws past after() itself. */
export function meteredAfter(work: Promise<unknown>): void {
  // As callbacks, not the promise: the queue Next runs after() callbacks in stays open while the
  // work runs, so each afterResponse() it makes joins it (lane 71726).
  after(() => work);
  try {
    const scope = requestScope();
    const rec = scope && open.get(scope);
    if (!rec) return;
    const l = { settled: false };
    (rec.later ??= []).push(l);
    // Settled as soon as the work settles, so work done before the request closes stays in its
    // row; after() gets the callback (lane 71726).
    const settled = work.then(
      () => settleLater(rec, l),
      () => settleLater(rec, l),
    );
    after(() => settled);
  } catch {
    /* uncounted: its CPU falls to "(unattributed)" as before */
  }
}

async function settleLater(rec: Open, l: { settled: boolean }): Promise<void> {
  l.settled = true;
  const row = rec.afterRow;
  if (!row || rec.later!.some((x) => !x.settled)) return;
  rec.afterRow = undefined;
  await close(row, 0);
}

// Telemetry rows ride this meter's flush (telemetry-queue.ts, lane 71734 R2) while a record of the
// running work is still open: the request's own, or the `(after)` row of work it handed on. Each
// close below writes them, so a row waits at most until the work that queued it ends.
setTelemetryHold(() => {
  const scope = requestScope();
  if (!scope || scope.isStaticGeneration) return false;
  const rec = open.get(scope);
  return !!rec && (!rec.closed || !!rec.afterRow);
});

/** The queued telemetry rows, with the meter's own when its flush is due, as one batch. A batch
 *  the store refuses keeps both for the next one. */
async function flush(now: number): Promise<void> {
  const queued = takeTelemetry();
  const stmts = queued.map((r) => r.stmt);
  if (appMeter.due(now)) {
    if (!(await appMeter.flush((rows) => meterFlush(rows, stmts), now)) && queued.length) returnTelemetry(queued);
  } else if (queued.length) {
    await meterFlush([], stmts).catch(() => returnTelemetry(queued));
  }
}

/** Record `rec` from its start to now, top up "(unattributed)", flush. */
async function close(rec: Open, invocations: number): Promise<void> {
  rec.closed = true;
  shared.inflight.delete(rec);
  const cpuNow = process.cpuUsage();
  const total = cpuTotal(cpuNow);
  const cpuUs = total - cpuTotal(rec.start.cpu);
  const now = Date.now();
  const day = utcDay(now);
  appMeter.record({
    day,
    route: rec.route,
    uid: rec.uid,
    invocations,
    cpuUs,
    wallMs: Math.round(performance.now() - rec.start.at),
    bytes: rec.bytes,
  });
  shared.bookedUs += cpuUs;
  // Work this request handed to meteredAfter and that is still running: its own row starts here,
  // before the top-up, which then stops where it starts.
  if (rec.later?.some((x) => !x.settled)) {
    rec.afterRow = { route: `${rec.route} (after)`, uid: rec.uid, start: { cpu: cpuNow, at: performance.now() }, bytes: 0 };
    shared.inflight.add(rec.afterRow);
  }
  topUp(day, total);
  // The request's own record keeps converge's trailing flush (lane 7647 F5) when nothing was due.
  const due = appMeter.due(now);
  await flush(now);
  if (!due && invocations > 0 && !shared.trailing) await trailingFlush(rec.start.at);
}

async function finish(rec: Open): Promise<void> {
  try {
    await close(rec, 1);
  } catch {
    /* counts that could not be taken are lost; the request is long answered */
  }
}

/** The tail of a burst (lane 7647, F5): counts not yet due used to wait for the instance's next
 *  request, and an instance retired first took them with it, so the meter erred low. One finish
 *  at a time holds its after() open until the counts are due and flushes them there; the rest
 *  leave theirs to it. It writes only when `due` would, so a burst costs at most one flush more
 *  than the due rule. A refused flush ends it (the counts stay for the next request), and it
 *  stops short of its request's function limit, after which the next finish takes over. */
async function trailingFlush(startedAt: number): Promise<void> {
  shared.trailing = true;
  try {
    for (let at = appMeter.dueAt(); at !== undefined; at = appMeter.dueAt()) {
      // At least a second: a wake that finds another flush still out does not spin.
      const wait = Math.max(1_000, at - Date.now());
      // Room for the flush's one 4-second telemetry attempt (store-fetch.ts) inside the limit.
      if (performance.now() + wait - startedAt > MAX_FUNCTION_MS - 10_000) return;
      await new Promise((r) => setTimeout(r, wait));
      const now = Date.now();
      if (appMeter.due(now) && !(await appMeter.flush(meterFlush, now))) return;
    }
  } finally {
    shared.trailing = false;
  }
}

/** The cron tick's work, on its route's row for the day with no user: how many steps ran, how
 *  many of them harvested, and whether a library rescan ran (lane 71734 R0). Never per user: a
 *  harvest count by uid would say when that person listened. Outside a request, nothing. */
export function meterTickCounts(c: { steps: number; harvests: number; rescans: number }): void {
  try {
    const scope = requestScope();
    if (!scope || scope.isStaticGeneration) return;
    appMeter.record({ day: utcDay(Date.now()), route: scope.route, uid: "-", invocations: 0, cpuUs: 0, wallMs: 0, bytes: 0, ...c });
  } catch {
    /* uncounted */
  }
}

/** The rows up to the process's CPU `total`, short of the oldest request still in flight (see
 *  `bookedUs` above). A request older than a function may run never finished; it stops counting. */
function topUp(day: string, total: number): void {
  let upTo = total;
  const at = performance.now();
  for (const r of shared.inflight) {
    if (at - r.start.at > MAX_FUNCTION_MS) shared.inflight.delete(r);
    else upTo = Math.min(upTo, cpuTotal(r.start.cpu));
  }
  for (const s of shared.starting) {
    if (at - s.at > MAX_FUNCTION_MS) shared.starting.delete(s);
    else upTo = Math.min(upTo, cpuTotal(s.cpu));
  }
  if (upTo <= shared.bookedUs) return;
  appMeter.record({ day, route: "(unattributed)", uid: "-", invocations: 0, cpuUs: upTo - shared.bookedUs, wallMs: 0, bytes: 0 });
  shared.bookedUs = upTo;
}
