// Lane 71763: a friend's whole path on converge/final, with six users (Rem and five friends). Rem and F1-F4
// are enrolled the production way and keep ticking; F5 is friend one and walks every screen and step in order:
//   /join (the form and the seat count), the request, the waiting screen, Rem's invite.mjs --list and
//   --approve, the join link, the approved screen, Connect (the claim at sign-in), the first Home (the
//   new-store note, nothing stored yet), the first harvest (Spotify's last 50 of 60 plays), Home again,
//   search, the history segments and the all-time list (F5's plays only, and nobody else sees F5's),
//   Disconnect and the daily run that finishes it, the sign-in after it (AccountDeleted), the return
//   (a new request, approval and Connect over the deleted row, 71736 F7), a removal at Spotify and the
//   way back through /reconnect, then a second removal held by Rem past day 4 (user.mjs --hold) and
//   deleted by the next daily run once he lifts it (--unhold).
// Lane 71762's world (lane 71716's harness): local files, a scripted Spotify per bearer and a scripted Turso
// Platform API. Nothing reaches a real store, Spotify, Turso or Vercel, and every person here is synthetic.
import "./lane71762-env";
import { existsSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./lane71762-world")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./lane71762-world")).nextServerMock(await orig()));
vi.mock("@libsql/client", async (orig) => (await import("./lane71762-meter")).meteredLibsql(await orig()));
vi.mock("next/cache", async () => await import("./stubs/next-cache-faithful"));
// Lane 72726: "/"'s waiting screen polls through useRouter (signup-client.tsx), as lane 72094's test stubs it.
vi.mock("next/navigation", async (orig) => ({ ...(await orig<typeof import("next/navigation")>()), useRouter: () => ({ refresh() {} }) }));
vi.setConfig({ testTimeout: 600_000 });
vi.mock("@/lib/turso-platform", async (orig) => ({ ...(await orig<Record<string, unknown>>()), userDatabaseOwner: (await import("./lane71762-world")).fileOwner }));

import {
  accountOf,
  afterQueue,
  appQuery,
  Browser,
  dbQuery,
  fileJoinRequest,
  fileOfDb,
  inBrowser,
  installFetch,
  inviteDeps,
  inviteLogs,
  MARKERS,
  markerOf,
  openJoinLink,
  outcomeText,
  PEOPLE,
  playsEndedBy,
  REM_UID,
  request,
  run,
  saveOut,
  seedRem,
  SESSION_COOKIE,
  SESSIONS,
  signIn,
  spotify,
  turso,
  type Person,
} from "./lane71762-world";
import type { HistorySegment } from "@/lib/history-segments";
import { HISTORY_SEGMENT_SHAPE } from "@/lib/search-shape";
import { SIGNUP_COPY } from "@/lib/signup-copy";
import { copy, ESCAPED, html as escaped, like, re, unescape } from "./copy-text";

const H = 3_600_000;
const OTHERS = ["REM", "F1", "F2", "F3", "F4"] as const;
const browsers = Object.fromEntries(PEOPLE.map((p) => [p, new Browser(p)])) as Record<Person, Browser>;
const uid = { REM: REM_UID } as Record<Person, string>;
let T0 = 0;
const allSteps: { t: number; uid: string; outcome: string }[] = [];
const f5Uids: string[] = [];
const story: Record<string, unknown> = {};

const invite = async (args: string[]) => ((await import("../scripts/invite.mjs")).main as (...a: unknown[]) => Promise<number>)(args, inviteDeps());
const user = async (args: string[]) =>
  ((await import("../scripts/user.mjs")).main as (...a: unknown[]) => Promise<number>)(args, { ...inviteDeps(), sleep: async (ms: number) => void vi.setSystemTime(Date.now() + ms) });
const dbOf = (p: Person) => (p === "REM" ? "lazyboy" : `lb-u-${uid[p]}`);
const fileExists = (name: string) => existsSync(fileOfDb(name).slice(5));
const foreign = (p: Person, text: string) => MARKERS.filter((m) => m !== markerOf(p) && text.includes(m));
const statusOf = async (u: string) => (await appQuery("SELECT status, status_at FROM users WHERE uid = ?", [u]))[0];
const playsOf = async (p: Person) => Number((await dbQuery(dbOf(p), "SELECT count(*) AS n FROM plays"))[0].n);
const text = (h: string) => h.replace(/<[^>]+>/g, " ").replace(ESCAPED, unescape).replace(/\s+/g, " ");

/** "/" as the browser sees it (lane 72726: the one-button join of Dec 21, 4937c2da, moved /join's
 *  screens there; /join only redirects): the sign-up screen's kind and its rendered text, or where
 *  the page redirected. `q` is the query: from=spotify after Spotify's 403, error= after a refusal. */
async function rootScreen(b: Browser, q: { from?: string; error?: string } = {}) {
  return inBrowser(b, async () => {
    let el: ReactElement<{ screen: { kind: string } }>;
    try {
      el = (await (await import("@/app/page")).default({ searchParams: Promise.resolve(q) })) as ReactElement<{ screen: { kind: string } }>;
    } catch (e) {
      const d = (e as { digest?: unknown })?.digest;
      if (typeof d === "string" && d.startsWith("NEXT_REDIRECT")) return { kind: null, redirect: d.split(";")[2] ?? "", text: "", connectButton: false };
      throw e;
    }
    const html = renderToStaticMarkup(el);
    // The Connect Spotify button, as against a sentence that names it.
    return { kind: el.props.screen.kind, redirect: null, text: text(html), connectButton: new RegExp(String.raw`<button[^>]*>\s*(${[copy("T14"), copy("T24"), copy("T26")].map((t) => re(escaped(t))).join("|")})\s*</button>`).test(html) };
  });
}

/** The request the browser's signed cookie names, as "/" reads it (pending-request.ts). */
async function cookieRequest(b: Browser) {
  const value = b.jar.get("lb-request");
  if (!value) return null;
  const { pendingRequestId, readPendingRequest } = await import("@/lib/pending-request");
  const rid = await inBrowser(b, async () => pendingRequestId(value, Date.now()));
  return rid ? { rid, read: await inBrowser(b, async () => readPendingRequest(rid, value)) } : null;
}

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

/** `p` removes the app at Spotify now; the tick finds out at the first refresh, once its hour-long access token
 *  has expired, so the clock moves 61 minutes on before `minutes` of ticks. */
async function removeAtSpotify(p: Person, minutes: number) {
  spotify.dead.add(p);
  vi.setSystemTime(Date.now() + 61 * 60_000);
  return tickFor(minutes);
}

/** The daily chores as the daily route runs Phase 4a's, the lease window waited out on the simulated clock. */
async function dailyChores() {
  const { runPhase4aChores } = await import("@/lib/daily-4a");
  const { deleteAccount, purgeDeparted, withdrawExpiredInvite } = await import("@/lib/deletion-runtime");
  const calls: { uid: string; from?: string; out: unknown }[] = [];
  const r = await runPhase4aChores({
    now: () => Date.now(),
    deleteAccount: async (u, from) => {
      const out = await deleteAccount(u, from);
      calls.push({ uid: u, from, out });
      return out;
    },
    withdrawInvite: withdrawExpiredInvite,
    purgeDeparted,
    reenableJobs: async () => "skipped",
    wait: async (ms) => void vi.setSystemTime(Date.now() + ms),
  });
  return { r, calls };
}

async function telemetryRows(u: string): Promise<number> {
  const c = (await import("@libsql/client")).createClient({ url: process.env.TELEMETRY_DATABASE_URL as string, intMode: "number" });
  try {
    const tables = (await c.execute("SELECT m.name AS name FROM sqlite_master m, pragma_table_info(m.name) p WHERE m.type = 'table' AND p.name = 'user_id'")).rows;
    let n = 0;
    for (const t of tables) n += Number((await c.execute({ sql: `SELECT count(*) AS n FROM ${String(t.name)} WHERE user_id = ?`, args: [u] })).rows[0].n);
    return n;
  } finally {
    c.close();
  }
}

async function store(p: Person) {
  const { forUserAt } = await import("@/lib/db");
  const { mintUid } = await import("@/lib/identity");
  return forUserAt(mintUid(uid[p]), dbOf(p));
}

async function homeOf(p: Person) {
  return run(browsers[p], async () => (await import("@/app/(app)/home/page")).default());
}

/** The all-time card's numbers in a rendered Home, and the capture notice's health. */
function homeFacts(t: string) {
  const card = /\{"plays":(\d+),"durationMs":(\d+),"since":/.exec(t);
  const health = /"health":(\{[^}]*\}|null)/.exec(t);
  return { card: card ? Number(card[1]) : null, health: health ? (JSON.parse(health[1]) as unknown) : "absent" };
}

/** Plays Spotify's script says F5 ended by now, newest first: the last 50 are what one harvest can fetch. */
const f5Spotify = () => playsEndedBy("F5", Date.now());

/** Connect: the claim at sign-in, then F5's uid read back by account. */
async function connect(): Promise<string> {
  const loc = await signIn(browsers.F5, "F5");
  story[`connect-${f5Uids.length + 1}`] = loc;
  expect(loc).not.toMatch(/error=/);
  const u = String((await appQuery("SELECT uid FROM users WHERE account_id = ? AND status = 'active'", [accountOf("F5")]))[0].uid);
  uid.F5 = u;
  f5Uids.push(u);
  return u;
}

async function disconnectF5() {
  expect(await signIn(browsers.F5, "F5")).not.toMatch(/error=/);
  const o = await inBrowser(browsers.F5, async () => {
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
  await seedRem();
  const loc = await signIn(browsers.REM, "REM");
  if (/error=/.test(loc)) throw new Error(`Rem's sign-in refused: ${loc}`);
  for (const p of ["F1", "F2", "F3", "F4"] as const) {
    const rid = await fileJoinRequest(browsers[p], p);
    if ((await invite(["--approve", rid])) !== 0) throw new Error(`approve ${p} failed`);
    const l = await signIn(browsers[p], p);
    if (/error=/.test(l)) throw new Error(`${p}'s sign-in refused: ${l}`);
    uid[p] = String((await appQuery("SELECT uid FROM users WHERE account_id = ?", [accountOf(p)]))[0].uid);
  }
  T0 = Date.now();
  // Everyone listened the day before T0; F5 played 60 songs from 05:00 to 08:00, so one harvest gets 50.
  spotify.dayStart = T0 - 86_400_000;
  SESSIONS.F5 = [[5 * 60, 180]];
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  vi.setSystemTime(T0);
  await tickFor(6);
}, 600_000);

describe("lane 71763: friend one's whole path on converge/final, six users", () => {
  // Lane 72726: since the one-button join (Dec 21, 4937c2da) a friend starts at /login's Connect
  // Spotify; Spotify's 403 for an account off the allowlist lands on "/?from=spotify", which shows the
  // request form. The form no longer shows the seat count, so the count is read where /join's counter
  // read it (app-db seatsHeld).
  it("the first Connect: Spotify refuses F5 (off the allowlist), \"/\" shows the request form; 5 of 6 places held (Rem and four friends)", async () => {
    expect(await rootScreen(browsers.F5)).toMatchObject({ kind: null, redirect: "/home" });
    spotify.notRegistered.add("F5");
    const loc = await signIn(browsers.F5, "F5");
    story.firstConnect = loc;
    expect(loc).toMatch(/\/\?from=spotify$/);
    expect(browsers.F5.jar.has(SESSION_COOKIE)).toBe(false);
    expect(await appQuery("SELECT count(*) AS n FROM users WHERE account_id = ?", [accountOf("F5")])).toEqual([{ n: 0 }]);
    const s = await rootScreen(browsers.F5, { from: "spotify" });
    story.joinForm = s.text;
    expect(s.kind).toBe("form");
    expect(s.text).toContain(SIGNUP_COPY.form.title);
    expect(s.text).toContain(SIGNUP_COPY.form.button);
    const { seatsHeld } = await import("@/lib/app-db");
    expect(await seatsHeld()).toBe(5);
    expect(foreign("F5", s.text)).toEqual([]);
  });

  it("the request, then the waiting screen; a Connect before approval is refused and writes nothing", async () => {
    const rid = await fileJoinRequest(browsers.F5, "F5");
    expect(await appQuery("SELECT status, uid, email FROM requests WHERE id = ?", [rid])).toEqual([{ status: "pending", uid: null, email: "f5@example.test" }]);
    const s = await rootScreen(browsers.F5);
    story.waiting = s.text;
    expect(s.kind).toBe("pending");
    expect(s.text).toContain(SIGNUP_COPY.pending.title);
    expect(s.connectButton).toBe(false);
    // Still off the allowlist: Spotify's 403 brings F5 back to "/", which stays on the waiting screen.
    const loc = await signIn(browsers.F5, "F5");
    story.connectBeforeApproval = loc;
    expect(loc).toMatch(/\/\?from=spotify$/);
    expect(await rootScreen(browsers.F5, { from: "spotify" })).toMatchObject({ kind: null, redirect: "/" });
    // An account Spotify lets through before Rem's approval is refused by the app.
    spotify.notRegistered.delete("F5");
    const loc2 = await signIn(browsers.F5, "F5");
    story.connectBeforeApprovalListed = loc2;
    expect(loc2).toMatch(/error=/);
    expect(browsers.F5.jar.has(SESSION_COOKIE)).toBe(false);
    expect(await appQuery("SELECT count(*) AS n FROM users WHERE account_id = ?", [accountOf("F5")])).toEqual([{ n: 0 }]);
    expect((await appQuery("SELECT status FROM requests WHERE id = ?", [rid]))[0].status).toBe("pending");
  });

  it("Rem: invite.mjs --list shows the request, --approve provisions F5's database and prints the join link", async () => {
    const rid = browsers.F5.jar.get("lb-request")!.split(".")[1];
    inviteLogs.length = 0;
    expect(await invite(["--list"])).toBe(0);
    expect(inviteLogs.some((l) => l.startsWith(`${rid}  pending`) && l.includes("f5@example.test"))).toBe(true);
    inviteLogs.length = 0;
    expect(await invite(["--approve", rid])).toBe(0);
    story.approveLog = [...inviteLogs];
    const req = (await appQuery("SELECT status, uid FROM requests WHERE id = ?", [rid]))[0];
    expect(req.status).toBe("approved");
    const row = (await appQuery("SELECT status, db_name FROM users WHERE uid = ?", [String(req.uid)]))[0];
    expect(row).toEqual({ status: "invited", db_name: `lb-u-${String(req.uid)}` });
    expect((await dbQuery(String(row.db_name), "SELECT value FROM meta WHERE key = 'owner_uid'"))[0].value).toBe(req.uid);
    expect(inviteLogs.some((l) => /6 places|refusing/.test(l))).toBe(false);
    expect(inviteLogs.filter((l) => l.includes("/api/join/link?t="))).toHaveLength(1);
  });

  // Lane 72726: "/"'s approved screen does not name the address (4937c2da), so the address is read
  // off the request the cookie names.
  it("the join link opened on F5's device, then the approved screen: You're in, the address, Connect Spotify", async () => {
    await openJoinLink(browsers.F5, inviteLogs.find((l) => l.includes("/api/join/link?t="))!);
    const s = await rootScreen(browsers.F5);
    story.approved = s.text;
    expect(s.kind).toBe("approved");
    const c = await cookieRequest(browsers.F5);
    expect(c?.read).toBe("approved");
    const { requestState } = await import("@/lib/app-db");
    expect(await requestState(c!.rid)).toEqual({ state: "approved", email: "f5@example.test" });
    expect(s.text).toContain(copy("T22"));
    expect(s.connectButton).toBe(true);
    expect(foreign("F5", s.text)).toEqual([]);
  });

  it("Connect: the claim at sign-in binds F5's account to the invited row; one token row; the request claimed", async () => {
    const u = await connect();
    expect(await statusOf(u)).toMatchObject({ status: "active" });
    expect((await appQuery("SELECT count(*) AS n FROM user_tokens WHERE uid = ?", [u]))[0].n).toBe(1);
    expect((await appQuery("SELECT status FROM requests WHERE uid = ?", [u]))[0].status).toBe("claimed");
    expect(await appQuery("SELECT status, count(*) AS n FROM users GROUP BY status")).toEqual([{ status: "active", n: 6 }]);
    // "/" reads the cookie's request as claimed; with F5's live session it goes on to Home.
    expect((await cookieRequest(browsers.F5))?.read).toBe("claimed");
    expect(await rootScreen(browsers.F5)).toMatchObject({ kind: null, redirect: "/home" });
  });

  it("the first Home, before any tick: F5's page, no plays, the new-store note, nothing of anyone else's", async () => {
    const o = await homeOf("F5");
    const t = outcomeText(o);
    story.firstHome = { kind: o.kind, facts: homeFacts(t) };
    expect(o.kind, t.slice(0, 200)).toBe("value");
    expect(foreign("F5", t)).toEqual([]);
    expect(homeFacts(t)).toEqual({ card: 0, health: { ok: false, staleForMs: null, reason: "stale" } });
    const { isNewStoreNote, captureHealthMessage, NEW_STORE_LINE } = await import("@/lib/capture-health");
    const h = { ok: false, staleForMs: null, reason: "stale" as const };
    expect([isNewStoreNote(h, false), captureHealthMessage(h, false)]).toEqual([true, NEW_STORE_LINE]);
  });

  it("the first harvest: F5's last 50 plays of the 60 Spotify holds, exactly those, in F5's database alone", async () => {
    const steps = await tickFor(3);
    expect(steps.filter((s) => s.uid === uid.F5).map((s) => s.outcome)).toContain("ok");
    expect(f5Spotify()).toHaveLength(60);
    const want = f5Spotify()
      .slice(0, 50)
      .map(([, end]) => end)
      .sort((a, b) => a - b);
    const got = (await dbQuery(dbOf("F5"), "SELECT played_at FROM plays ORDER BY played_at")).map((r) => Date.parse(String(r.played_at)));
    story.firstHarvest = { stored: got.length, first: got[0] && new Date(got[0]).toISOString(), last: got.at(-1) && new Date(got.at(-1)!).toISOString() };
    expect(got).toEqual(want);
    for (const p of OTHERS) {
      const rows = await dbQuery(dbOf(p), "SELECT count(*) AS n FROM plays WHERE track_id LIKE 'f5-%'");
      expect({ p, n: rows[0].n }).toEqual({ p, n: 0 });
    }
  });

  it("Home after the harvest: the all-time card reads 50, the capture line is healthy, only F5's songs", async () => {
    const o = await homeOf("F5");
    const t = outcomeText(o);
    story.homeAfter = homeFacts(t);
    expect(o.kind).toBe("value");
    expect(t).toContain(markerOf("F5"));
    expect(foreign("F5", t)).toEqual([]);
    expect(homeFacts(t).card).toBe(50);
    expect(homeFacts(t).health).toMatchObject({ ok: true, reason: null });
  });

  it("search, the history segments and the all-time list: F5's own 50 plays; another friend's song finds nothing", async () => {
    const h = await run(browsers.F5, async () => (await import("@/app/api/search/history/route")).GET(request("/api/search/history")));
    expect(h.kind === "response" && h.status).toBe(200);
    expect(outcomeText(h)).toContain(markerOf("F5"));
    expect(foreign("F5", outcomeText(h))).toEqual([]);
    if (h.kind === "response") expect((JSON.parse(h.text) as { u: string }).u).toBe(uid.F5);
    const hits = await inBrowser(browsers.F5, async () => (await import("@/app/(app)/history-actions")).searchPlaysAction("only-song"));
    expect(hits.length).toBeGreaterThan(0);
    expect(foreign("F5", JSON.stringify(hits))).toEqual([]);
    expect(hits.reduce((a, r) => a + r.plays, 0)).toBe(50);
    for (const q of ["F1-only", "REM-only", "F4-only-artist"]) {
      const none = await inBrowser(browsers.F5, async () => (await import("@/app/(app)/history-actions")).searchPlaysAction(q));
      expect({ q, none }).toEqual({ q, none: [] });
    }
    const all = await inBrowser(browsers.F5, async () => (await import("@/app/(app)/history-actions")).allTimePlaysAction());
    expect(foreign("F5", JSON.stringify(all))).toEqual([]);
    expect(all.reduce((a, r) => a + r.plays, 0)).toBe(50);
    const s = await store("F5");
    expect((await s.getAllTimeStats()).plays).toBe(50);
    const m = await s.getHistoryManifest();
    let segPlays = 0;
    for (const [seg, v] of m.segments) {
      const o = await run(browsers.F5, async () =>
        (await import("@/app/api/search/h/[segment]/route")).GET(request(`/api/search/h/${seg}?v=${encodeURIComponent(`${m.epoch}.${v}`)}&s=${HISTORY_SEGMENT_SHAPE}`), { params: Promise.resolve({ segment: seg }) }),
      );
      expect(o.kind === "response" && o.status, seg).toBe(200);
      if (o.kind !== "response") continue;
      const body = JSON.parse(o.text) as HistorySegment;
      expect(body.u).toBe(uid.F5);
      expect(foreign("F5", o.text)).toEqual([]);
      segPlays += body.plays.length;
    }
    expect(segPlays).toBe(50);
    story.segments = m.segments;
  });

  it("nobody else sees F5: Rem's and every friend's Home, search payload and search answer carry no F5 song", async () => {
    for (const p of OTHERS) {
      const home = outcomeText(await homeOf(p));
      const hist = outcomeText(await run(browsers[p], async () => (await import("@/app/api/search/history/route")).GET(request("/api/search/history"))));
      const hits = await inBrowser(browsers[p], async () => (await import("@/app/(app)/history-actions")).searchPlaysAction("F5-only"));
      expect({ p, home: foreign(p, home), hist: foreign(p, hist), hits }).toEqual({ p, home: [], hist: [], hits: [] });
    }
  });

  it("Disconnect: /disconnected at once, deleting; the daily run finishes it: database, rows, token, request, telemetry gone", async () => {
    const u = uid.F5;
    story.telemetryBefore = await telemetryRows(u);
    const o = await disconnectF5();
    story.disconnect = o;
    expect(JSON.stringify(o)).toMatch(/\/disconnected/);
    expect((await statusOf(u)).status).toBe("deleting");
    const { r } = await dailyChores();
    story.disconnectChores = r.deletions;
    expect(await statusOf(u)).toMatchObject({ status: "deleted" });
    expect(turso.dbs.has(`lb-u-${u}`)).toBe(false);
    expect(fileExists(`lb-u-${u}`)).toBe(false);
    for (const t of ["user_tokens", "sync_state", "requests"]) expect({ t, n: (await appQuery(`SELECT count(*) AS n FROM ${t} WHERE uid = ?`, [u]))[0].n }).toEqual({ t, n: 0 });
    expect(await telemetryRows(u)).toBe(0);
    const steps = await tickFor(4);
    expect(steps.filter((s) => s.uid === u)).toEqual([]);
    expect(steps.filter((s) => s.outcome !== "ok")).toEqual([]);
  });

  it("the sign-in after Disconnect: AccountDeleted with the date, and /login says to ask Rem for a new invite", async () => {
    browsers.F5.jar.delete(SESSION_COOKIE);
    const loc = await signIn(browsers.F5, "F5");
    story.signInAfterDisconnect = loc;
    expect(loc).toMatch(/\/login\?error=AccountDeleted&on=\d{4}-\d{2}-\d{2}$/);
    const { loginErrorMessage } = await import("@/lib/login-error");
    const on = /on=(\d{4}-\d{2}-\d{2})/.exec(loc)![1];
    expect(loginErrorMessage("AccountDeleted", on)).toBe(copy("AU13", { date: on }));
    expect(browsers.F5.jar.has(SESSION_COOKIE)).toBe(false);
  });

  // Lane 72726: the deletion reports friend-left so Rem frees F5's place on Spotify's allowlist
  // (deletion.ts, 71802-1); F5's next Connect then meets the 403 and "/?from=spotify" offers the form.
  it("the return: \"/\" offers the form again, a new request, Rem's approval, Connect over the deleted row, a new empty database, the last 50 again", async () => {
    const first = uid.F5;
    spotify.notRegistered.add("F5");
    expect(await signIn(browsers.F5, "F5")).toMatch(/\/\?from=spotify$/);
    const s0 = await rootScreen(browsers.F5, { from: "spotify" });
    expect(s0.kind).toBe("form");
    expect(s0.text).toContain(SIGNUP_COPY.form.title);
    const rid = await fileJoinRequest(browsers.F5, "F5");
    expect((await rootScreen(browsers.F5)).kind).toBe("pending");
    inviteLogs.length = 0;
    expect(await invite(["--approve", rid])).toBe(0);
    spotify.notRegistered.delete("F5");
    expect((await rootScreen(browsers.F5)).kind).toBe("approved");
    const u = await connect();
    expect(u).not.toBe(first);
    expect(await appQuery("SELECT account_id FROM users WHERE uid = ?", [first])).toEqual([{ account_id: null }]);
    expect(await playsOf("F5")).toBe(0);
    const steps = await tickFor(3);
    expect(steps.filter((s) => s.uid === u).map((s) => s.outcome)).toContain("ok");
    expect(await playsOf("F5")).toBe(50);
    expect(homeFacts(outcomeText(await homeOf("F5"))).card).toBe(50);
  });

  it("F5 removes the app at Spotify: revoked at the first refusal, Home sends them to /reconnect, a sign-in brings them back with their plays", async () => {
    const u = uid.F5;
    const plays = await playsOf("F5");
    const steps = await removeAtSpotify("F5", 3);
    expect(steps.filter((s) => s.uid !== u && s.outcome !== "ok")).toEqual([]);
    expect((await statusOf(u)).status).toBe("revoked");
    const page = await homeOf("F5");
    story.revokedHome = page;
    expect(page).toEqual({ kind: "redirect", to: "/reconnect" });
    const rc = await run(browsers.F5, async () => (await import("@/app/(auth)/reconnect/page")).default());
    // The page is async since Rem's one-row /reconnect (Dec 23, 2026: it reads the stop time), so
    // its markup is the run's own value; the four-day note is gone by that ruling.
    const rcText = outcomeText(rc);
    expect(rc.kind).toBe("value");
    expect(rcText).toContain(copy("AC6"));
    expect(rcText).toMatch(like("AC8"));
    expect(rcText).not.toContain("four days");
    spotify.dead.delete("F5");
    expect(await signIn(browsers.F5, "F5")).not.toMatch(/error=/);
    expect((await statusOf(u)).status).toBe("active");
    expect(await playsOf("F5")).toBe(plays);
    const after = await tickFor(3);
    expect(after.filter((s) => s.uid === u).map((s) => s.outcome)).toContain("ok");
  });

  it("removed again; Rem holds F5 (user.mjs --hold): the daily run on day 4 keeps the account and every play", async () => {
    const u = uid.F5;
    // Past the 24-hour window of F5's first removal, so this one is F5's alone too.
    vi.setSystemTime(Date.now() + 25 * H);
    await tickFor(2);
    await removeAtSpotify("F5", 3);
    const st = await statusOf(u);
    expect(st.status).toBe("revoked");
    const plays = await playsOf("F5");
    inviteLogs.length = 0;
    expect(await user(["--hold", u])).toBe(0);
    story.holdLog = [...inviteLogs];
    expect(inviteLogs.join(" ")).toContain("held, no day-4 deletion until --unhold");
    vi.setSystemTime(Number(st.status_at) + 72 * H + H);
    const { r, calls } = await dailyChores();
    story.heldChores = r.deletions;
    expect(r.deletions).toMatch(/held:hold/);
    expect(calls.filter((c) => c.uid === u)).toEqual([]);
    expect((await statusOf(u)).status).toBe("revoked");
    expect(fileExists(dbOf("F5"))).toBe(true);
    expect(await playsOf("F5")).toBe(plays);
  });

  it("Rem lifts the hold (--unhold): the next daily run deletes F5; the sign-in after it is AccountDeleted", async () => {
    const u = uid.F5;
    inviteLogs.length = 0;
    expect(await user(["--unhold", u])).toBe(0);
    expect(inviteLogs.join(" ")).toContain("hold lifted");
    vi.setSystemTime(Date.now() + 24 * H);
    const { r, calls } = await dailyChores();
    story.unheldChores = { deletions: r.deletions, calls };
    expect(calls.filter((c) => c.uid === u).map((c) => c.from)).toContain("revoked");
    expect(await statusOf(u)).toMatchObject({ status: "deleted" });
    expect(turso.dbs.has(`lb-u-${u}`)).toBe(false);
    expect(fileExists(`lb-u-${u}`)).toBe(false);
    spotify.dead.delete("F5");
    expect(await signIn(browsers.F5, "F5")).toMatch(/error=AccountDeleted/);
  });

  it("Rem and F1-F4 through all of it: every step ok, their databases and plays kept, none named F5", async () => {
    await tickFor(3);
    const theirs = allSteps.filter((s) => !f5Uids.includes(s.uid));
    expect(theirs.filter((s) => s.outcome !== "ok")).toEqual([]);
    for (const p of OTHERS) {
      expect({ p, exists: fileExists(dbOf(p)) }).toEqual({ p, exists: true });
      expect({ p, plays: (await playsOf(p)) > 0 }).toEqual({ p, plays: true });
      expect({ p, f5: (await dbQuery(dbOf(p), "SELECT count(*) AS n FROM plays WHERE track_id LIKE 'f5-%'"))[0].n }).toEqual({ p, f5: 0 });
    }
    saveOut("friend-path.json", { f5Uids, story, steps: allSteps.length, f5Steps: allSteps.filter((s) => f5Uids.includes(s.uid)).map((s) => s.outcome) });
  });
});
