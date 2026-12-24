// Lane 71762, scenario 8 (new on the P2/P3 port line, fix/71730-port, with lane 71730's data-loss fixes): the
// dead-grant paths for six users over six simulated days, each grant failure more than 24 hours from the next so
// none is an app-wide event (grant-policy.ts):
//   - F2 revokes the app (invalid_grant) on day 0: the tick stops F2 (needs_reconnect), confirms it 10 minutes
//     on, marks F2 revoked, and the daily chores delete F2 on day 4; F2's sign-in afterwards is AccountDeleted.
//   - F3 revokes on day 1 and reconnects on day 2: their page sends them to sign in again, the sign-in brings
//     them back to active with their data, capture resumes, and day 4's chores leave them alone.
//   - F1's grant dies on day 4 and F1 signs in again within the 10 minutes: never revoked.
//   - F4 revokes on day 2; on F4's day 4 the chores read F4 due, and F4 signs in while the run is still busy
//     retrying F5's Disconnect (the retry runs before day 4's list): 71712-1's fix (the deletion starts only from
//     the status and status_at the list read) must keep F4's account and data. F5's deletion finishes in the
//     same run. A refused day-4 deletion for status records no event (71712-5).
// Rem's ticks stay ok throughout. Local files, a scripted Spotify and a scripted Turso Platform API only.
// Lane 71763 ran it on converge/final (d5ba354b), which differs from the port line by design in three places:
// a friend's young grant is `revoked` at the first invalid_grant, with no confirming refresh 10 minutes on
// (Rem, Dec 19, 2:58 AM; lane 71808; app-db.ts decideDeadGrant), so F1 is revoked before signing in again;
// a revoked friend's Home sends them to /reconnect (71762-1, fixed by d33758d6), checked here for F3 and F1;
// and the day-4 job passes the status it listed, "revoked", where the port line passed status and status_at
// (daily-4a.ts deps.deleteAccount(uid, "revoked"); deletion.ts runDeletion's `from`).
import "./lane71762-env";
import { existsSync } from "node:fs";
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./lane71762-world")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./lane71762-world")).nextServerMock(await orig()));
vi.mock("@libsql/client", async (orig) => (await import("./lane71762-meter")).meteredLibsql(await orig()));
vi.mock("next/cache", async () => await import("./stubs/next-cache-faithful"));
// Hundreds of store round trips a test: on a loaded Mac (load average near 100 on Dec 19) the default 15 s is too short.
vi.setConfig({ testTimeout: 600_000 });
vi.mock("@/lib/turso-platform", async (orig) => ({ ...(await orig<Record<string, unknown>>()), userDatabaseOwner: (await import("./lane71762-world")).fileOwner }));

import { afterQueue, appQuery, dbQuery, enrollAll, fileOfDb, inBrowser, installFetch, MARKERS, markerOf, outcomeText, PEOPLE, request, run, saveOut, SESSIONS, signIn, spotify, turso, type Person, type World } from "./lane71762-world";
import type { DeletionOutcome } from "@/lib/deletion";
// converge/final passes the listed status alone (daily-4a.ts DailyDeps.deleteAccount `from`).
type DeletionExpect = string;

const H = 3_600_000;
let w: World;
let T0 = 0;
const allSteps: { t: number; uid: string; outcome: string }[] = [];
const dbOf = (p: Person) => (p === "REM" ? "lazyboy" : `lb-u-${w.uid[p]}`);
const statusOf = async (p: Person) => (await appQuery("SELECT status, status_at FROM users WHERE uid = ?", [w.uid[p]]))[0];
const playsOf = async (p: Person) => Number((await dbQuery(dbOf(p), "SELECT count(*) AS n FROM plays"))[0].n);
const fileExists = (name: string) => existsSync(fileOfDb(name).slice(5));
const foreign = (p: Person, text: string) => MARKERS.filter((m) => m !== markerOf(p) && text.includes(m));

async function tickFor(minutes: number) {
  const { liveTickDeps } = await import("@/lib/sync/tick-deps");
  const { runTick, PHASE3_TICK } = await import("@/lib/sync/tick");
  const steps: { uid: string; outcome: string }[] = [];
  for (let i = 0; i < minutes; i++) {
    vi.setSystemTime(Date.now() + 60_000);
    const afters: Promise<unknown>[] = [];
    const deps = { ...liveTickDeps(async () => {}), after: (x: Promise<unknown>) => void afters.push(x), budgetMode: async () => "normal" as const, config: { ...PHASE3_TICK, signups: "invite" as const } };
    const r = await runTick(deps, `Bearer ${process.env.CRON_SECRET}`);
    await Promise.allSettled(afters);
    for (const s of r.detail?.steps ?? []) {
      steps.push({ uid: s.uid, outcome: s.outcome });
      allSteps.push({ t: Date.now(), uid: s.uid, outcome: s.outcome });
    }
  }
  return steps;
}

/** To `T0 + hours`, then `minutes` of ticks. */
async function at(hours: number, minutes = 3) {
  vi.setSystemTime(T0 + hours * H);
  return tickFor(minutes);
}

/** `p` removes the app at Spotify now; the tick finds out at the first refresh, once the hour-long
 *  access token it holds has expired, so the clock moves 61 minutes on before `minutes` of ticks. */
async function revokeAtSpotify(p: Person, minutes: number) {
  spotify.dead.add(p);
  vi.setSystemTime(Date.now() + 61 * 60_000);
  return tickFor(minutes);
}

/** The daily chores as the daily route runs them, with deleteAccount wrapped so a test can act mid-run. */
async function dailyChores(onDelete?: (uid: string, expect?: DeletionExpect) => Promise<void>) {
  const { runPhase4aChores } = await import("@/lib/daily-4a");
  const { deleteAccount, purgeDeparted, withdrawExpiredInvite } = await import("@/lib/deletion-runtime");
  const calls: { uid: string; expect?: DeletionExpect; out: DeletionOutcome }[] = [];
  const r = await runPhase4aChores({
    now: () => Date.now(),
    deleteAccount: async (uid, expect) => {
      if (onDelete) await onDelete(uid, expect);
      const out = await deleteAccount(uid, expect);
      calls.push({ uid, expect, out });
      return out;
    },
    withdrawInvite: withdrawExpiredInvite,
    purgeDeparted,
    reenableJobs: async () => "skipped",
    wait: async (ms) => void vi.setSystemTime(Date.now() + ms),
  });
  return { r, calls };
}

async function disconnect(p: Person) {
  expect(await signIn(w.browsers[p], p)).not.toMatch(/error=/);
  const o = await inBrowser(w.browsers[p], async () => {
    const { disconnectAction } = await import("@/app/(app)/actions");
    const fd = new FormData();
    fd.set("confirm", "disconnect");
    // The uid the page renders for the session (disconnect-form.tsx), as the form posts it.
    const formUid = (await (await import("@/lib/auth")).auth().catch(() => null))?.uid;
    if (formUid) fd.set("uid", formUid);
    try {
      return { value: await disconnectAction(fd) };
    } catch (e) {
      return { digest: String((e as { digest?: unknown }).digest ?? e) };
    }
  });
  afterQueue.splice(0);
  return o;
}

beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  installFetch();
  w = await enrollAll();
  T0 = Date.now();
  // Everyone's listening day is the day before T0, so the first ticks land each user's last 50 plays.
  spotify.dayStart = T0 - 86_400_000;
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  vi.setSystemTime(T0);
  await tickFor(14);
}, 120_000);

describe("scenario 8: day-4 deletion and reconnect, six users, with lane 71730's fixes", () => {
  it("day 0: F2 revokes; the tick stops F2, confirms it 10 minutes on, and marks F2 revoked; the others stay ok", async () => {
    const steps = await revokeAtSpotify("F2", 30);
    expect((await statusOf("F2")).status).toBe("revoked");
    expect(steps.filter((s) => s.uid !== w.uid.F2 && s.outcome !== "ok")).toEqual([]);
    expect((await appQuery("SELECT code FROM events WHERE uid = ? ORDER BY id", [w.uid.F2])).map((e) => e.code)).toEqual(["invalid-grant", "revoked"]);
    expect(await appQuery("SELECT count(*) AS n FROM events WHERE code = 'grant-wide'")).toEqual([{ n: 0 }]);
  }, 120_000);

  it("day 1: F3 revokes 26 hours after F2 and is revoked too, on their own (not an app-wide event)", async () => {
    await at(26, 3);
    await revokeAtSpotify("F3", 30);
    expect((await statusOf("F3")).status).toBe("revoked");
    expect(await appQuery("SELECT count(*) AS n FROM events WHERE code = 'grant-wide'")).toEqual([{ n: 0 }]);
  }, 120_000);

  it("day 2: F4 revokes 26 hours after F3 and is revoked", async () => {
    await at(52, 3);
    await revokeAtSpotify("F4", 30);
    expect((await statusOf("F4")).status).toBe("revoked");
  }, 120_000);

  it("day 2: F3 reconnects: Home sends them to sign in again, the sign-in makes them active with their data, capture resumes", async () => {
    const plays = await playsOf("F3");
    const page = await run(w.browsers.F3, async () => (await import("@/app/(app)/home/page")).default());
    expect(page).toEqual({ kind: "redirect", to: "/reconnect" });
    saveOut("s8-revoked-home.json", page);
    expect(foreign("F3", outcomeText(page))).toEqual([]);
    expect(outcomeText(page)).not.toContain(markerOf("F3"));
    spotify.dead.delete("F3");
    expect(await signIn(w.browsers.F3, "F3")).not.toMatch(/error=/);
    expect((await statusOf("F3")).status).toBe("active");
    SESSIONS.F3 = [...SESSIONS.F3, [Math.ceil((Date.now() - spotify.dayStart) / 60_000) + 1, 9]];
    const steps = await tickFor(14);
    expect(steps.filter((s) => s.uid === w.uid.F3).map((s) => s.outcome)).toContain("ok");
    expect(await playsOf("F3")).toBe(plays + 3);
    const h = await run(w.browsers.F3, async () => (await import("@/app/api/search/history/route")).GET(request("/api/search/history")));
    expect(h.kind === "response" && h.status).toBe(200);
    expect(outcomeText(h)).toContain(markerOf("F3"));
    expect(foreign("F3", outcomeText(h))).toEqual([]);
  }, 120_000);

  it("day 3, 1 hour past F2's third day: the chores delete F2 alone; F3, reconnected, and F4, not yet due, are kept", async () => {
    vi.setSystemTime(Number((await statusOf("F2")).status_at) + 72 * H + H);
    const { r, calls } = await dailyChores();
    expect(r.deletions).toMatch(/^retried none; day4 pending:window; invites none; after the window done/);
    expect(calls.map((c) => c.uid)).toEqual([w.uid.F2, w.uid.F2]);
    expect(await statusOf("F2")).toMatchObject({ status: "deleted" });
    expect(turso.dbs.has(dbOf("F2"))).toBe(false);
    expect(fileExists(dbOf("F2"))).toBe(false);
    for (const t of ["user_tokens", "sync_state", "requests"]) expect((await appQuery(`SELECT count(*) AS n FROM ${t} WHERE uid = ?`, [w.uid.F2]))[0].n).toBe(0);
    expect((await statusOf("F3")).status).toBe("active");
    expect((await statusOf("F4")).status).toBe("revoked");
    for (const p of ["F3", "F4"] as Person[]) expect(fileExists(dbOf(p))).toBe(true);
    expect(await signIn(w.browsers.F2, "F2")).toMatch(/error=AccountDeleted/);
  }, 120_000);

  it("day 4: F1's grant dies, F1 is revoked at once (no confirming refresh), and signs in again minutes later: back to active", async () => {
    await at(100, 3);
    await revokeAtSpotify("F1", 3);
    expect((await statusOf("F1")).status).toBe("revoked");
    const page = await run(w.browsers.F1, async () => (await import("@/app/(app)/home/page")).default());
    expect(page).toEqual({ kind: "redirect", to: "/reconnect" });
    spotify.dead.delete("F1");
    expect(await signIn(w.browsers.F1, "F1")).not.toMatch(/error=/);
    const steps = await tickFor(20);
    expect((await statusOf("F1")).status).toBe("active");
    expect(steps.filter((s) => s.uid === w.uid.F1).map((s) => s.outcome)).toContain("ok");
    expect((await appQuery("SELECT code FROM events WHERE uid = ? ORDER BY id", [w.uid.F1])).map((e) => e.code)).toEqual(["invalid-grant", "revoked"]);
  }, 120_000);

  it("F4's day 4: F4 signs in while the chores retry F5's Disconnect; the day-4 job refuses on the moved status_at, F4 keeps account and data, F5 finishes", async () => {
    const f4 = await statusOf("F4");
    const f4Plays = await playsOf("F4");
    vi.setSystemTime(Number(f4.status_at) + 72 * H + H);
    const o = await disconnect("F5");
    expect(JSON.stringify(o)).toMatch(/disconnected/);
    expect((await statusOf("F5")).status).toBe("deleting");
    let signedIn = false;
    const { r, calls } = await dailyChores(async (uid) => {
      if (uid === w.uid.F5 && !signedIn) {
        signedIn = true;
        spotify.dead.delete("F4");
        expect(await signIn(w.browsers.F4, "F4")).not.toMatch(/error=/);
      }
    });
    expect(signedIn).toBe(true);
    const f4Call = calls.find((c) => c.uid === w.uid.F4);
    expect(f4Call).toEqual({ uid: w.uid.F4, expect: "revoked", out: { kind: "refused", reason: "status" } });
    expect(r.deletions).toMatch(/day4 refused:status/);
    expect((await statusOf("F4")).status).toBe("active");
    expect(fileExists(dbOf("F4"))).toBe(true);
    expect(await playsOf("F4")).toBe(f4Plays);
    expect((await appQuery("SELECT count(*) AS n FROM user_tokens WHERE uid = ?", [w.uid.F4]))[0].n).toBe(1);
    expect((await appQuery("SELECT count(*) AS n FROM events WHERE code = 'deletion-refused'"))[0].n).toBe(0);
    expect(await statusOf("F5")).toMatchObject({ status: "deleted" });
    expect(turso.dbs.has(dbOf("F5"))).toBe(false);
    const steps = await tickFor(5);
    expect(steps.filter((s) => s.uid === w.uid.F4).map((s) => s.outcome)).toContain("ok");
    const h = await run(w.browsers.F4, async () => (await import("@/app/api/search/history/route")).GET(request("/api/search/history")));
    expect(h.kind === "response" && h.status).toBe(200);
    expect(outcomeText(h)).toContain(markerOf("F4"));
  }, 120_000);

  it("Rem's every step over the six days was ok, and only the deleted friends' databases are gone", async () => {
    expect(allSteps.filter((s) => s.uid === w.uid.REM && s.outcome !== "ok")).toEqual([]);
    for (const p of PEOPLE) expect({ p, exists: fileExists(dbOf(p)) }).toEqual({ p, exists: !["F2", "F5"].includes(p) });
  });
});
