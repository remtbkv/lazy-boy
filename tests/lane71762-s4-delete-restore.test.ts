// Lane 71762, scenario 4 (lane 71716 dc614080 on the P2/P3 port line, fix/71730-port): one friend leaves completely while the
// other five keep working, then a friend restored under a new name is deleted.
//   A. F1 presses Disconnect (actions.ts disconnectAction, after a fresh sign-in); the deletion job
//      runs its first steps at once and the daily chores (daily-4a.ts) finish it after the lease
//      window and sweep the `deleted` row five days on. Afterwards nothing of F1's is left: rows,
//      database, tokens, request, telemetry; F1's old cookie and a new sign-in are refused; the other
//      five users' ticks and reads carry on.
//   B. F2 is restored by PLAN §12.5's runbook as `lb-u-<uid>-r1` (DISPATCH.md's Dec 11 note: lane 24
//      stopped at §13.2's gate because such a friend could not be deleted). The app serves F2 from the
//      copy; then F2 presses Disconnect, and every database of F2's must be gone with the rows.
// The runtime's Platform API calls run as written against the scripted Turso in lane71762-world.ts;
// only the owner read is replaced (it opens https://<host>, which a local file cannot answer).
// Lane 71763 ran it on converge/final (d5ba354b), where restore8's deletion is merged, so 4B and 4C
// pass and no deletion is refused: 4D now checks that neither restored friend's deletion left a
// `deletion-refused` event (the refusal's own event is tests/lane71730-deletion-refusal-event.test.ts).
// The 4A sweep reads the health check first, as converge's lane71716-s4 does (lanes 71803, 71737).
import "./lane71762-env";
import { copyFileSync, existsSync } from "node:fs";
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./lane71762-world")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./lane71762-world")).nextServerMock(await orig()));
vi.mock("@libsql/client", async (orig) => (await import("./lane71762-meter")).meteredLibsql(await orig()));
vi.mock("next/cache", async () => await import("./stubs/next-cache-faithful"));
// Hundreds of store round trips a test: on a loaded Mac (load average near 100 on Dec 19) the default 15 s is too short.
vi.setConfig({ testTimeout: 600_000 });
vi.mock("@/lib/turso-platform", async (orig) => ({ ...(await orig<Record<string, unknown>>()), userDatabaseOwner: (await import("./lane71762-world")).fileOwner }));

import {
  afterQueue,
  appQuery,
  dbQuery,
  dumpText,
  enrollAll,
  fileOfDb,
  inBrowser,
  installFetch,
  inviteDeps,
  inviteLogs,
  markerOf,
  outcomeText,
  PEOPLE,
  request,
  run,
  SESSION_COOKIE,
  signIn,
  spotify,
  turso,
  type Person,
  type World,
} from "./lane71762-world";

let w: World;
const dbOf = (p: Person) => (p === "REM" ? "lazyboy" : `lb-u-${w.uid[p]}`);
const fileExists = (name: string) => existsSync(fileOfDb(name).slice(5));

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
    steps.push(...(r.detail?.steps ?? []).map((s) => ({ uid: s.uid, outcome: s.outcome })));
  }
  return steps;
}

async function dailyChores() {
  const { runPhase4aChores } = await import("@/lib/daily-4a");
  const { deleteAccount, purgeDeparted, withdrawExpiredInvite } = await import("@/lib/deletion-runtime");
  return runPhase4aChores({
    now: () => Date.now(),
    deleteAccount,
    withdrawInvite: withdrawExpiredInvite,
    purgeDeparted,
    reenableJobs: async () => "skipped",
    wait: async (ms) => void vi.setSystemTime(Date.now() + ms),
  });
}

/** Disconnect as the friend does it: a fresh sign-in, then the form with the word typed. The
 *  action's own retry after the lease window is left out (it waits 52 s of real time); the daily
 *  chores finish the job, as they do for any run cut off. */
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

/** Every row of the app database that names `uid`, table by table. */
async function appRowsNaming(uid: string): Promise<string[]> {
  const tables = await appQuery("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
  const out: string[] = [];
  for (const t of tables) for (const r of await appQuery(`SELECT * FROM ${String(t.name)}`)) if (JSON.stringify(r).includes(uid)) out.push(`${String(t.name)} ${JSON.stringify(r)}`);
  return out;
}

async function telemetryRows(uid: string): Promise<number> {
  const c = (await import("@libsql/client")).createClient({ url: process.env.TELEMETRY_DATABASE_URL as string, intMode: "number" });
  try {
    const tables = (await c.execute("SELECT m.name AS name FROM sqlite_master m, pragma_table_info(m.name) p WHERE m.type = 'table' AND p.name = 'user_id'")).rows;
    let n = 0;
    for (const t of tables) n += Number((await c.execute({ sql: `SELECT count(*) AS n FROM ${String(t.name)} WHERE user_id = ?`, args: [uid] })).rows[0].n);
    return n;
  } finally {
    c.close();
  }
}

beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  installFetch();
  w = await enrollAll();
  spotify.dayStart = Date.now() - 86_400_000;
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  vi.setSystemTime(Date.now());
  await tickFor(14);
}, 120_000);

describe("scenario 4A: F1 disconnects and the deletion chore removes them; the other five keep working", () => {
  it("before: F1 has rows, a database, a token, a request and telemetry", async () => {
    expect((await appQuery("SELECT status FROM users WHERE uid = ?", [w.uid.F1]))[0].status).toBe("active");
    expect(fileExists(dbOf("F1"))).toBe(true);
    expect(Number((await dbQuery(dbOf("F1"), "SELECT count(*) AS n FROM plays"))[0].n)).toBeGreaterThan(0);
    expect(await telemetryRows(w.uid.F1)).toBeGreaterThan(0);
    expect((await appQuery("SELECT count(*) AS n FROM requests WHERE uid = ?", [w.uid.F1]))[0].n).toBe(1);
  });

  it("Disconnect: signed out, deleting, token, queue and request gone, database destroyed", async () => {
    const o = await disconnect("F1");
    expect(JSON.stringify(o)).toMatch(/disconnected/);
    expect((await appQuery("SELECT status FROM users WHERE uid = ?", [w.uid.F1]))[0].status).toBe("deleting");
    for (const t of ["user_tokens", "sync_state", "requests"]) expect((await appQuery(`SELECT count(*) AS n FROM ${t} WHERE uid = ?`, [w.uid.F1]))[0].n).toBe(0);
    expect(turso.dbs.has(dbOf("F1"))).toBe(false);
    expect(fileExists(dbOf("F1"))).toBe(false);
  });

  it("the daily chores finish it after the lease window: deleted, telemetry gone, everyone else's kept", async () => {
    const others = await Promise.all(PEOPLE.filter((p) => p !== "F1").map((p) => telemetryRows(w.uid[p])));
    const r = await dailyChores();
    expect(r.deletions).toMatch(/done/);
    expect((await appQuery("SELECT status, db_name FROM users WHERE uid = ?", [w.uid.F1]))[0]).toEqual({ status: "deleted", db_name: `deleted:${w.uid.F1}` });
    expect(await telemetryRows(w.uid.F1)).toBe(0);
    expect(await Promise.all(PEOPLE.filter((p) => p !== "F1").map((p) => telemetryRows(w.uid[p])))).toEqual(others);
  });

  it("F1's old cookie is refused, and a new sign-in is told the account was deleted", async () => {
    w.browsers.F1.jar.delete(SESSION_COOKIE);
    const res = await run(w.browsers.F1, async () => (await import("@/app/api/search/history/route")).GET(request("/api/search/history")));
    expect(res.kind === "response" && res.status).toBe(401);
    expect(await signIn(w.browsers.F1, "F1")).toMatch(/error=AccountDeleted/);
  });

  it("the other five keep working: their steps ok, F1 never claimed, their reads their own", async () => {
    const steps = await tickFor(6);
    expect(steps.filter((s) => s.uid === w.uid.F1)).toEqual([]);
    expect(steps.filter((s) => s.uid !== w.uid.F1 && s.outcome !== "ok")).toEqual([]);
    for (const p of PEOPLE.filter((x) => x !== "F1")) {
      const o = await run(w.browsers[p], async () => (await import("@/app/api/search/history/route")).GET(request("/api/search/history")));
      expect(o.kind === "response" && o.status).toBe(200);
      expect(outcomeText(o)).toContain(markerOf(p));
    }
  });

  it("five days on, the sweep removes the deleted row: no app-database row names F1 at all", async () => {
    vi.setSystemTime(Date.now() + 5 * 86_400_000);
    // The hourly health check runs in those days: it reports step 1's friend-left event (lane 71803,
    // finding 71802-1), and the orphan-events sweep takes an event only once reported (lane 71737 F2).
    await (await import("@/lib/app-db")).readHealth(Date.now());
    await dailyChores();
    expect(await appRowsNaming(w.uid.F1)).toEqual([]);
  });
});

/** PLAN §12.5's runbook for a user's database: a copy under a new name, its owner checked, a new
 *  store_epoch, the user paused, users.db_name moved, the original's owner_uid deleted, resumed. */
async function restoreAsR1(p: Person): Promise<string> {
  const r1 = `${dbOf(p)}-r1`;
  copyFileSync(fileOfDb(dbOf(p)).slice(5), fileOfDb(r1).slice(5));
  turso.dbs.set(r1, { Hostname: `${r1}-remtbkv.example`, group: "default" });
  expect((await dbQuery(r1, "SELECT value FROM meta WHERE key = 'owner_uid'"))[0].value).toBe(w.uid[p]);
  await dbQuery(r1, "UPDATE meta SET value = ? WHERE key = 'store_epoch'", [`restored-epoch-${p}`]);
  await appQuery("UPDATE sync_state SET state = 'paused' WHERE uid = ?", [w.uid[p]]);
  await appQuery("UPDATE users SET db_name = ? WHERE uid = ?", [r1, w.uid[p]]);
  await dbQuery(dbOf(p), "DELETE FROM meta WHERE key = 'owner_uid'");
  await appQuery("UPDATE sync_state SET state = 'idle' WHERE uid = ?", [w.uid[p]]);
  return r1;
}

describe("scenario 4B: a friend restored as lb-u-<uid>-r1 (PLAN §12.5) is served from it, then deleted", () => {
  const r1 = () => `${dbOf("F2")}-r1`;

  it("the runbook: copy, owner checked, new store_epoch, paused, db_name moved, the original's owner_uid deleted, resumed", async () => {
    // A restore makes a database with a new name (a dump or point-in-time copy of the original).
    expect(await restoreAsR1("F2")).toBe(r1());
    const before = await dumpText(dbOf("F2"));
    spotify.forcePlaying = true;
    const steps = await tickFor(3);
    spotify.forcePlaying = false;
    expect(steps.filter((s) => s.uid === w.uid.F2).map((s) => s.outcome)).toContain("ok");
    expect(await dumpText(dbOf("F2"))).toBe(before);
    expect(String((await dbQuery(r1(), "SELECT value FROM meta WHERE key = 'probe'"))[0]?.value ?? "")).toContain("f2-t1");
    const o = await run(w.browsers.F2, async () => (await import("@/app/api/search/history/route")).GET(request("/api/search/history")));
    expect(o.kind === "response" && o.status).toBe(200);
    expect(outcomeText(o)).toContain(markerOf("F2"));
    expect(outcomeText(o)).toContain("restored-epoch-F2");
  });

  it("F2 disconnects: the row reaches deleted and both lb-u-<uid>-r1 and the original lb-u-<uid> are destroyed", async () => {
    const o = await disconnect("F2");
    const chores = await dailyChores();
    const row = (await appQuery("SELECT status FROM users WHERE uid = ?", [w.uid.F2]))[0];
    const left = [r1(), dbOf("F2")].filter((n) => turso.dbs.has(n) || fileExists(n));
    const { deleteAccount } = await import("@/lib/deletion-runtime");
    const job = await deleteAccount(w.uid.F2);
    expect({ disconnect: o, row, left, job, chores: chores.deletions }).toEqual({ disconnect: o, row: { status: "deleted" }, left: [], job: { kind: "done" }, chores: chores.deletions });
  });

  it("71712-5 on converge/final: F2's deletion was not refused, so no deletion-refused event names anyone", async () => {
    const ev = await appQuery("SELECT uid, code FROM events WHERE code = 'deletion-refused' ORDER BY id");
    expect(ev).toEqual([]);
  });
});

describe("scenario 4C: Rem removes a restored friend from the Mac (user.mjs --remove)", () => {
  it("F3 restored as lb-u-<uid>-r1, then removed: exit 0, deleted, both databases destroyed", async () => {
    const r1 = await restoreAsR1("F3");
    // Loosened, as tests/isolation/invite-user-scripts.test.ts does (converge/final typechecks tests).
    const user = (await import("../scripts/user.mjs")).main as (...args: unknown[]) => Promise<number>;
    inviteLogs.length = 0;
    const code = await user(["--remove", w.uid.F3], { ...inviteDeps(), sleep: async (ms: number) => void vi.setSystemTime(Date.now() + ms) });
    const row = (await appQuery("SELECT status FROM users WHERE uid = ?", [w.uid.F3]))[0];
    const left = [r1, dbOf("F3")].filter((n) => turso.dbs.has(n) || fileExists(n));
    expect({ code, row, left, log: inviteLogs.join(" | ") }).toEqual({ code: 0, row: { status: "deleted" }, left: [], log: expect.stringContaining("deleted") });
  });

  it("71712-5 on converge/final: user.mjs --remove was not refused, so no deletion-refused event names F3", async () => {
    const ev = await appQuery("SELECT uid FROM events WHERE code = 'deletion-refused' AND uid = ?", [w.uid.F3]);
    expect(ev).toEqual([]);
  });
});
