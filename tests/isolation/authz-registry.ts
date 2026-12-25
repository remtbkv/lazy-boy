// The authorization map (docs/multi-user/AUTHZ.md is generated from this file): every server
// entry point against every principal, each cell allow / deny / isolated, the rule in today's
// code that decides it (or a finding where there is none), and, where today's single-user code
// does not meet the target yet, what it does today and the phase that changes it.
//
// Targets:
//   allow    — reaches what `does` says (for Rem's own entry points: Rem's data, rows or grant);
//              for a public entry point: not refused.
//   deny     — refused, and nothing of Rem's read into the answer, written, or called on Spotify.
//   isolated — a friend: never Rem's data, rows or Spotify grant. Until Phase 4a that means
//              refused (only the owner signs in); from Phase 4a, their own data only.
//
// `today` is set only where today's observed verdict differs from the target; the suite pins it
// (tests/isolation/authz-map.test.ts) so the cell flips red the day its phase lands, and that
// lane deletes `today` and `phase` from the cell.
//   P1  lane 1945_lb_mu_12 (Phase 1's turn): requireUser everywhere, the uid on the session and
//       its identity check, forUser, userCache, uid in ETags and bodies, /usage admin-only,
//       /api/metrics' uid, auth_time's 30 days.
//   P2  lane 15 (Phase 2's turn): the identity read (status, session_epoch), per-user tokens.
//   P3  lane 17 (Phase 3's turn): the per-user tick and the daily chores under daily_at.
//   P4a lane 19 (Phase 4a's turn): Log out bumps session_epoch, the invite claim, the bounds.
//   L07 lane 1945_lb_mu_07 (the interim pinger): CRON_SECRET_EXT on /api/cron/sync.
import {
  OWNER_UID,
  type Observed,
  type Outcome,
  type Principal,
  PRINCIPALS,
  pageUidOf,
  REM_DAY,
  REM_PLAYLIST,
  remSessionState,
  params,
  request,
} from "./authz-harness";
import { ctx } from "./authz-context";
import { logoutForm } from "../page-user";
import { pageUserHeader } from "@/lib/user-storage";
import { DAILY_STATS_DAYS } from "@/lib/history-days";
import { HISTORY_SEGMENT_SHAPE } from "@/lib/search-shape";
import { copy } from "../copy-text";

export type Target = "allow" | "deny" | "isolated";
export type Phase = "P1" | "P2" | "P3" | "P4a" | "L07";
export type FindingId = `F${number}`;
export type Cell = { target: Target; today?: Observed; phase?: Phase; rule: string; finding?: FindingId };
export type Kind = "route" | "action" | "page" | "layout" | "auth";
export type Entry = {
  id: string;
  file: string;
  kind: Kind;
  /** Where today's code decides who gets in: a string that must still be in `gateFile ?? file`. */
  gate: string | null;
  gateFile?: string;
  /** Does an allowed call touch Rem's data, rows or Spotify grant? Then Rem's allow cell must
   *  observe exactly that (the positive control); otherwise allow only means "not refused". */
  reaches?: boolean;
  does: string;
  cells: Record<Principal, Cell>;
  invoke?: (p: Principal) => Promise<unknown>;
  refused?: (o: Outcome) => boolean;
  /** Runs after the principal is set up, before the call (e.g. start a task to poll). */
  before?: () => Promise<void>;
  /** Rem's state outside his database that this entry changes (his app-database rows). */
  watch?: () => Promise<string>;
};

// ── Findings: cells for which today's code has no explicit rule ────────────────────────────
export const FINDINGS: Record<FindingId, { title: string; detail: string; owner: string }> = {
  F1: {
    title: "Any cookie signed with AUTH_SECRET is served as the owner",
    detail:
      "Before Phase 1 (lane 12): the session never named its user (auth.ts's jwt callback read the one global token row for every cookie), so a friend's, a revoked friend's, or any other validly signed cookie reached Rem's store and Rem's Spotify grant on every user entry point. Then only the owner-only signIn callback (src/lib/owner.ts) and AUTH_SECRET's secrecy stood in front of it. Closed for Phase 1 in its turn (lane 12): every request's cookie passes the identity check (src/lib/identity.ts), which knows one uid, OWNER_UID; requireUser is the only source of a uid. Phase 2 adds status and session_epoch.",
    owner: "P1: the uid on the session, its identity check and requireUser (lane 12); P2: status and session_epoch from the identity read (lane 15)",
  },
  F2: {
    title: "A session whose Spotify grant is gone still reads the whole library and history",
    detail:
      "Before Phase 1 (lane 12): the two search routes, the six history actions, /api/metrics and /api/tasks/[id] checked only that a session existed (!!auth()). Once the token row was gone (Log out, or invalid_grant) the session carried `error` and every page refused it, but these kept serving Rem's data to it, including a cookie copied before Log out. PLAN §5.4 says requireUser applies the pages' rule to them; mu/phase1's gateFromSession allowed an errored session (canCallSpotify: false), which would have kept serving it. Closed in Phase 1's turn (lane 12): requireUser refuses a session whose grant is gone on every entry point (src/lib/session-gate.ts).",
    owner: "P1 (lane 12): requireUser applying PLAN §5.4's rule; P4a (lane 19): Log out bumps session_epoch",
  },
  F3: {
    title: "Log out does not end a cookie",
    detail:
      "logout deletes the browser's cookie and the global token row, but the JWE stays valid for its 30 days, and GET /api/auth/session (and POST, Auth.js's session update) re-issues it with a fresh 30 days on every read. A copy left on a shared computer is refused only while the token row is absent: the next sign-in anywhere brings it back to full access.",
    owner: "P1: auth_time's 30-day bound (lane 12); P4a: Log out bumps session_epoch (lane 19)",
  },
  F4: {
    title: "logout runs with no session check",
    detail:
      "Before Phase 1 (lane 12): the logout server action cleared the global Spotify token row in after() whoever posted it: no cookie, a forged or stale cookie, a friend. Anyone who could post the action stopped closed-app capture until Rem signed in again (the cron then answered 503 'no token'), and plays past Spotify's last 50 were lost. Closed in Phase 1's turn (lane 12): logout clears only the gated user's own token row; a refused caller gets only its cookie cleared.",
    owner: "P1 (lane 12, item 6: every action onto requireActionUser, logout included)",
  },
  F5: {
    title: "/usage has no admin rule",
    detail:
      "Before Phase 1 (lane 12): any session saw the operator's page: the rows-read ledger, per-page client timings and the Spotify call breakdown with raw paths. PLAN §6.2 layer 7 says both 'require is_admin' and 'for any user but the admin, aggregated'; lane 12's brief says admin-only, which this map takes. Closed in Phase 1's turn (lane 12): /usage is the admin's; anyone else gets notFound() after requirePageUser.",
    owner: "P1 (lane 12, item 6)",
  },
  F6: {
    title: "Search payloads carry no user: ETags without a uid, bodies revalidated from the HTTP cache",
    detail:
      "Before Phase 1 (lane 12): the library and history ETags were \"lib-<shape>-<version>-<day>\" with per-store counters that collided across users, the bodies were `private, max-age=0, must-revalidate` (kept in the HTTP cache after sign-out) and carried no `u`, and the cached reads behind them keyed on the version alone. Closed in Phase 1's turn (lane 12): both ETags carry the uid and the store epoch, the bodies are `private, no-store` with `u`, and every cached read goes through userCache (uid and epoch in the key).",
    owner: "P1 (lane 12, items 3-4; PLAN §6.2 layers 4 and 6)",
  },
  F7: {
    title: "One cron check for every cron route, and CRON_SECRET_EXT about to join it",
    detail:
      "Until the store split, /api/cron/sync ran the daily chores for any CRON_SECRET holder who sent x-vercel-cron; origin/main moved them to /api/cron/daily (75aea82), so that header opens nothing now (the red team pins it). What is left: three cron routes (daily, store-bench, usage-check) share cronAuthorized() in src/lib/cron-auth.ts, which admits CRON_SECRET alone; /api/cron/sync and /api/cron/health call cronCaller(), which also admits CRON_SECRET_EXT. Lane 07's brief takes mu/phase1's src/lib/cron-auth.ts byte for byte, a different file under the same name (cronCaller, no cronAuthorized): taken whole it removes the export four routes import; folded into cronAuthorized it opens /api/cron/daily, /api/cron/store-bench and /api/cron/usage-check to cron-job.org's secret, which PLAN §5.5 forbids (EXT opens /api/cron/sync and /api/cron/health only). Today the rule is explicit (EXT is unknown to cronAuthorized()); the cronjobOrg cells of those three routes are the tripwire.",
    owner: "L07 (lane 07, done on mu/pinger: cronAuthorized stays CRON_SECRET-only, cronCaller beside it opens /api/cron/sync and, since dd50003a, /api/cron/health); P1 (lane 12's rebase meets the same add/add on cron-auth.ts)",
  },
  F8: {
    title: "/home reads Rem's store before its gate",
    detail:
      "Before Phase 1 (lane 12): home/page.tsx ran getHomePayload, the cooldown and capture health in one Promise.all with auth(): an anonymous request paid three store reads before the redirect (nothing shipped; the cost landed on the shared store budget). Closed in Phase 1's turn (lane 12): Home's reads start after requirePageUser.",
    owner: "P1 (lane 12, item 6: Home's first wave behind the gate)",
  },
  F9: {
    title: "Phase 1's claims are not checked: a cookie never expires by age",
    detail:
      "Before Phase 1 (lane 12): auth_time was not read, so a 31-day-old sign-in was still a session as long as the cookie kept being renewed (F3). PLAN §5.4 bounds a session to 30 days from its sign-in. Closed by the identity check (mu/phase1): auth_time over 30 days refuses the cookie.",
    owner: "P1 (lane 12: the identity check reads auth_time)",
  },
  F10: {
    title: "The cron's owner alarm and per-user outcome would go to cron-job.org",
    detail:
      "/api/cron/sync answers its outcome (added counts, the 503 'no token' alarm) to whoever holds a secret. PLAN §7.2 step 0: cron-job.org gets a bare {\"ok\":true}, since it keeps response bodies and disables a job after a run of failures.",
    owner: "L07 (lane 07, item 2, done on mu/pinger: the owner alarm and the outcome answer the Zenbook's CRON_SECRET only, cron-job.org gets a bare {\"ok\":true}); P3 (lane 17: Phase 3's tick keeps both, and the Zenbook's outcome names no friend's trigger or count)",
  },
  F11: {
    title: "Background tasks have no owner",
    detail:
      "Before Phase 1 (lane 12): /api/tasks/[id] answered any session the task's full record, result included; only the random id stood in the way. Closed by mu/phase1: tasks record their owner and getTaskFor answers another user's task as missing.",
    owner: "P1 (mu/phase1 built getTaskFor; lane 12 carries it)",
  },
};

// ── Rules shared by many cells ───────────────────────────────────────────────────────────
const R = {
  owner: "the owner's session: the identity check allows OWNER_UID, Phase 1's one user (src/lib/identity.ts)",
  noCookie: "carries no session cookie; user entry points read only the cookie, so auth() is null and the Authorization header is never consulted",
  badJwe: "the JWE does not decrypt under the current AUTH_SECRET, so Auth.js answers no session (auth() null)",
  friend:
    "requireUser: Phase 1's identity check knows one uid, OWNER_UID, so this cookie's uid is refused (the jwt callback signs it out) before any read",
  deadGrantRefused:
    "Log out bumped session_epoch (account.ts), so the copy's `ep` no longer matches and the identity read refuses it; its token row is gone too",
  cronOnly: "cronAuthorized() (src/lib/cron-auth.ts) reads only `Authorization: Bearer $CRON_SECRET`, timing-safe, an unset secret matching nobody; a cookie is not a secret",
  cronCaller: "cronCaller() (src/lib/cron-auth.ts) reads only `Authorization: Bearer $CRON_SECRET` (the Zenbook) or `Bearer $CRON_SECRET_EXT` (cron-job.org), timing-safe, an unset secret matching nobody; a cookie is not a secret",
};

function userCells(anonRule: string, over: Partial<Record<Principal, Cell>> = {}): Record<Principal, Cell> {
  const cells: Record<Principal, Cell> = {
    anon: { target: "deny", rule: anonRule },
    rem: { target: "allow", rule: R.owner },
    friendA: { target: "isolated", rule: R.friend },
    friendB: { target: "isolated", rule: R.friend },
    revoked: { target: "deny", rule: R.friend },
    vercelCron: { target: "deny", rule: R.noCookie },
    zenbookPinger: { target: "deny", rule: R.noCookie },
    zenbookRecorder: { target: "deny", rule: R.noCookie },
    cronjobOrg: { target: "deny", rule: R.noCookie },
    staleSecret: { target: "deny", rule: R.badJwe },
    staleLogout: { target: "deny", rule: R.deadGrantRefused },
    forged: { target: "deny", rule: R.badJwe },
  };
  return { ...cells, ...over };
}

function publicCells(rule: string, over: Partial<Record<Principal, Cell>> = {}): Record<Principal, Cell> {
  const cells = Object.fromEntries(PRINCIPALS.map((p) => [p, { target: "allow", rule } as Cell])) as Record<Principal, Cell>;
  return { ...cells, ...over };
}

function cronCells(over: Partial<Record<Principal, Cell>> = {}, check: string = R.cronOnly): Record<Principal, Cell> {
  const deny = (why: string): Cell => ({ target: "deny", rule: `${check}; ${why}` });
  const cells: Record<Principal, Cell> = {
    anon: deny("no header → 401"),
    rem: deny("Rem's cookie → 401"),
    friendA: deny("a cookie → 401"),
    friendB: deny("a cookie → 401"),
    revoked: deny("a cookie → 401"),
    vercelCron: { target: "allow", rule: "Bearer $CRON_SECRET" },
    zenbookPinger: { target: "allow", rule: "Bearer $CRON_SECRET" },
    zenbookRecorder: deny("a Spotify bearer is not the secret → 401"),
    cronjobOrg: deny("CRON_SECRET_EXT never opens this route (PLAN §5.5)"),
    staleSecret: deny("a cookie → 401"),
    staleLogout: deny("a cookie → 401"),
    forged: deny("a cookie → 401"),
  };
  return { ...cells, ...over };
}

const APPROVER_TEST_SECRET = "authz-approver-secret-0123456789abcdef";

function approverCells(): Record<Principal, Cell> {
  const rule =
    "approverRefusal() (src/lib/approver-auth.ts) reads only `x-approver-secret`, compared with APPROVER_SECRET in constant time; no principal here carries it, and a cookie or a cron bearer is not it → 401";
  return Object.fromEntries(PRINCIPALS.map((p) => [p, { target: "deny", rule } as Cell])) as Record<Principal, Cell>;
}

const EXT_TRIPWIRE: Cell = {
  target: "deny",
  rule: "CRON_SECRET_EXT is unknown to cronAuthorized() → 401; PLAN §5.5 keeps it out of every cron route but sync and health",
  finding: "F7",
};

// ── Invocation helpers ───────────────────────────────────────────────────────────────────
const route = <M extends string>(path: string, method: M) => async () => {
  const mod = (await import(/* @vite-ignore */ path)) as Record<M, (...a: unknown[]) => Promise<Response>>;
  return mod[method];
};

/** A page's request header (src/lib/tab-user.ts), from the page `p` had open. */
const fromPageOf = (p: Principal) => pageUserHeader(pageUidOf(p));

/** An action of actions.ts that takes its page's uid first. */
const pageAction = (p: Principal, name: string, ...args: unknown[]) => action(name, pageUidOf(p), ...args);

async function action(name: string, ...args: unknown[]): Promise<unknown> {
  const mod = (await import("@/app/(app)/actions")) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  return mod[name](...args);
}

async function friendsAction(name: string, ...args: unknown[]): Promise<unknown> {
  const mod = (await import("@/app/(app)/friends/actions")) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  return mod[name](...args);
}
/** The friends actions' gate refusal: requireActionUser's own answers only. */
const friendsActionRefused = (o: Outcome) =>
  o.kind === "value" && (o.value as { ok?: unknown; error?: unknown; retry?: unknown } | null)?.ok === false &&
  ((o.value as { error?: unknown }).error === copy("ER16") || (o.value as { retry?: unknown }).retry === true);

async function historyAction(name: string, ...args: unknown[]): Promise<unknown> {
  const mod = (await import("@/app/(app)/history-actions")) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  return mod[name](...args);
}

async function authRoute(method: "GET" | "POST", path: string, init: { body?: string; headers?: Record<string, string> } = {}) {
  const { GET, POST } = await import("@/app/api/auth/[...nextauth]/route");
  const req = request(path, { method, body: init.body, headers: init.headers });
  const { NextRequest } = await import("next/server");
  return (method === "GET" ? GET : POST)(new NextRequest(req));
}

/** Auth.js's double-submit CSRF pair: the cookie it sets and the token a form posts back. */
async function csrf(): Promise<string> {
  const res = await authRoute("GET", "/api/auth/csrf");
  for (const c of res.headers.getSetCookie()) {
    const [kv] = c.split(";");
    const i = kv.indexOf("=");
    ctx.cookies.set(kv.slice(0, i), kv.slice(i + 1));
  }
  return ((await res.json()) as { csrfToken: string }).csrfToken;
}

function absorbCookies(res: Response): void {
  for (const c of res.headers.getSetCookie()) {
    const [kv, ...attrs] = c.split(";");
    const i = kv.indexOf("=");
    const name = kv.slice(0, i);
    const value = kv.slice(i + 1);
    if (!value || attrs.some((a) => /max-age=0|expires=thu, 01 jan 1970/i.test(a.trim()))) ctx.cookies.delete(name);
    else ctx.cookies.set(name, value);
  }
}

/** Run the OAuth round trip as `person` (whose Spotify code the stand-in maps to them) and
 *  return the callback's response. Without `dance`, the callback arrives with no state or PKCE
 *  cookie: a replayed or injected callback URL. `method` POST sends the same URL by POST, which
 *  Auth.js also dispatches to its callback (it reads the query: Spotify's provider is not form_post). */
export async function oauthCallback(person: string | null, dance = true, method: "GET" | "POST" = "GET"): Promise<Response> {
  let state = "authz-no-state";
  if (dance) {
    const token = await csrf();
    const res = await authRoute("POST", "/api/auth/signin/spotify", {
      body: new URLSearchParams({ csrfToken: token, callbackUrl: "/home" }).toString(),
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
    absorbCookies(res);
    const loc = res.headers.get("location") ?? "";
    state = new URL(loc).searchParams.get("state") ?? state;
  }
  const code = `code-${person ?? "REM"}`;
  return authRoute(method, `/api/auth/callback/spotify?code=${code}&state=${encodeURIComponent(state)}`);
}

const PERSON: Partial<Record<Principal, string>> = { rem: "REM", friendA: "A", friendB: "B", revoked: "R", anon: "NOTREG" };

const sessionBodyRefused = (o: Outcome) =>
  o.kind === "response" && (o.status >= 400 || o.text.trim() === "null" || o.text.trim() === "{}");
const nowPlayingRefused = (o: Outcome) =>
  o.kind === "response" && o.status === 200 && (JSON.parse(o.text) as { playing?: unknown }).playing === null;
// Lane 72094: Spotify's 403 under SIGNUPS=invite lands on "/?from=spotify", a refusal too.
const callbackRefused = (o: Outcome) =>
  o.kind === "response" && /\/login\?error=|error=|\/\?from=spotify$/.test(o.headers.get("location") ?? "");
/** Log out's answer to anyone: this browser signed out and sent to /signed-out. Whether it ended
 *  anything is read from Rem's session state (the entry's `watch`), not from the redirect. */
const signedOutOnly = (o: Outcome) =>
  o.kind === "redirect" && ["/signed-out", "/login"].includes(new URL(o.to, "http://127.0.0.1:3000").pathname);

// GET and POST /api/auth/session run the same session action and the same jwt callback.
const SESSION_CELLS: Record<Principal, Cell> = {
  ...userCells("no cookie → null"),
  rem: { target: "allow", rule: "the cookie decodes; the session callback adds `uid`, `admin` and `error` (tokens stay off the session, SECURITY.md)" },
  friendA: { target: "isolated", rule: "the jwt callback's identity check refuses a uid that is not OWNER_UID → no session (null)" },
  friendB: { target: "isolated", rule: "the jwt callback's identity check refuses a uid that is not OWNER_UID → no session (null)" },
  revoked: { target: "deny", rule: "the jwt callback's identity check refuses a uid that is not OWNER_UID → no session (null)" },
  staleLogout: {
    target: "deny",
    rule: "Log out bumped session_epoch, so the jwt callback's identity read refuses the copy (ep 0) and Auth.js clears it: no session (F3 closed in P4a)",
    finding: "F3",
  },
};

// GET and POST /api/auth/callback/spotify run the same OAuth callback.
const CALLBACK_CELLS: Record<Principal, Cell> = {
  anon: { target: "deny", rule: "a stranger off the dev-mode allowlist: /v1/me 403 → /?from=spotify (lane 72094; /login?error=SpotifyNotRegistered under SIGNUPS=owner), nothing written" },
  rem: { target: "allow", rule: "his account_id names the admin row → the token row is written and a cookie set" },
  friendA: {
    target: "isolated",
    rule: "resolveSignIn: no row for this account_id and no request cookie → AccessDenied before the token write; with an approved request's cookie and SIGNUPS=invite, the claim gives them their own uid and row (claim-signin.test.ts)",
  },
  friendB: {
    target: "isolated",
    rule: "resolveSignIn: no row for this account_id and no request cookie → AccessDenied before the token write; with an approved request's cookie and SIGNUPS=invite, the claim gives them their own uid and row (claim-signin.test.ts)",
  },
  revoked: { target: "deny", rule: "resolveSignIn: no row for this account_id → AccessDenied; a disabled row is refused with 'ask Rem'" },
  vercelCron: { target: "deny", rule: "a callback with no state or PKCE cookie → Auth.js InvalidCheck → /login?error=" },
  zenbookPinger: { target: "deny", rule: "a callback with no state or PKCE cookie → Auth.js InvalidCheck → /login?error=" },
  zenbookRecorder: { target: "deny", rule: "a callback with no state or PKCE cookie → Auth.js InvalidCheck → /login?error=" },
  cronjobOrg: { target: "deny", rule: "a callback with no state or PKCE cookie → Auth.js InvalidCheck → /login?error=" },
  staleSecret: { target: "deny", rule: "a replayed callback URL with Rem's code but no state cookie → InvalidCheck" },
  staleLogout: { target: "deny", rule: "a replayed callback URL with Rem's code but no state cookie → InvalidCheck" },
  forged: { target: "deny", rule: "a replayed callback URL with Rem's code but no state cookie → InvalidCheck" },
};
// The admin page's actions (lane 71796) answer { ok: false } for a missing request too; only the
// gate's two answers (no session, not the admin) are a refusal.
const adminActionRefused = (o: Outcome) =>
  o.kind === "value" && [copy("ER16"), copy("AD12")].includes(String((o.value as { error?: unknown } | null)?.error));

// ── The entries ──────────────────────────────────────────────────────────────────────────
export const ENTRIES: Entry[] = [
  // Route handlers
  {
    id: "GET /api/build",
    file: "src/app/api/build/route.ts",
    kind: "route",
    gate: null,
    does: "returns this deployment's build id; no store, no session",
    cells: publicCells("public by design: a git sha already public in every asset URL (route comment, GOTCHAS)"),
    invoke: async () => (await route("@/app/api/build/route", "GET")())(),
  },
  {
    id: "GET /api/now-playing",
    file: "src/app/api/now-playing/route.ts",
    kind: "route",
    gate: "const user = await requireUser();",
    does: "reads Spotify's player state (/me/player) with Rem's grant; reads and writes the context-name cache (contexts)",
    cells: userCells("requireUser refused → 200 {playing:null} with no store read (deliberately not 401: polled every 6 s)"),
    refused: nowPlayingRefused,
    invoke: async () => (await route("@/app/api/now-playing/route", "GET")())(),
  },
  {
    id: "POST /api/sync",
    file: "src/app/api/sync/route.ts",
    kind: "route",
    gate: "const user = await requireRouteTabUser(req);",
    does: "the cron's step for the session's user under the cron's lease (PLAN §7.6): /me/player with their grant, a recently-played harvest into their plays when the policy says so; meta user_tz_offset and user_tz from the cookies, only when they change",
    cells: userCells("requireRouteTabUser: no session → 401 with the signed-out marker before any read"),
    invoke: async (p) => (await route("@/app/api/sync/route", "POST")())(request("/api/sync", { method: "POST", headers: fromPageOf(p) })),
  },
  {
    id: "POST /api/metrics",
    file: "src/app/api/metrics/route.ts",
    kind: "route",
    gate: "const user = await requireRouteUser();",
    does: "appends client timing rows to client_metrics under the session's uid (shown on /usage), or nothing when the body does not name it as the page's user; drops server-only event names",
    cells: userCells("requireRouteUser: no session → 401 with the signed-out marker before any read"),
    invoke: async (p) =>
      (await route("@/app/api/metrics/route", "POST")())(
        request("/api/metrics", { method: "POST", body: { session: "s", u: pageUidOf(p), events: [{ page: "/home", event: "ttfb", value: 1 }] } }),
      ),
  },
  {
    id: "GET /api/search/library",
    file: "src/app/api/search/library/route.ts",
    kind: "route",
    gate: "const user = await requireRouteUser();",
    does: "returns every track in a playlist or Liked Songs (the library index), ETag'd with the uid, private, no-store",
    cells: userCells("requireRouteUser: no session → 401 with the signed-out marker before any read"),
    invoke: async () => (await route("@/app/api/search/library/route", "GET")())(request("/api/search/library")),
  },
  {
    id: "GET /api/search/history",
    file: "src/app/api/search/history/route.ts",
    kind: "route",
    gate: "const user = await requireRouteUser();",
    does: "returns every played track and every play (the history index), ETag'd with the uid, private, no-store",
    cells: userCells("requireRouteUser: no session → 401 with the signed-out marker before any read"),
    invoke: async () => (await route("@/app/api/search/history/route", "GET")())(request("/api/search/history")),
  },
  {
    id: "GET /api/search/h/[segment]",
    file: "src/app/api/search/h/[segment]/route.ts",
    kind: "route",
    gate: "const user = await requireRouteUser();",
    does: "returns one history segment (a UTC month's plays, or the catalog's) at the version the manifest names, private, no-store, the uid only in the body",
    cells: userCells("requireRouteUser: no session → 401 with the signed-out marker before any read"),
    invoke: async () => {
      // The month of seedRem's plays (an hour ago).
      const segment = new Date(Date.now() - 50 * 60_000).toISOString().slice(0, 7);
      return (await route("@/app/api/search/h/[segment]/route", "GET")())(
        request(`/api/search/h/${segment}?s=${HISTORY_SEGMENT_SHAPE}`),
        params({ segment }),
      );
    },
  },
  {
    id: "GET /api/tasks/[id]",
    file: "src/app/api/tasks/[id]/route.ts",
    kind: "route",
    gate: "const user = await requireRouteUser();",
    does: "returns one background task's progress and result from the in-process registry, to its owner only (getTaskFor)",
    cells: userCells("requireRouteUser: no session → 401 with the signed-out marker before any read"),
    before: async () => {
      const { runTask, taskDone } = await import("@/lib/tasks/registry");
      // Owned by Rem: Phase 1's runTask takes the owner's uid as a third argument; today's ignores it.
      const run = runTask as unknown as (label: string, work: () => Promise<string>, owner: string) => { id: string };
      const t = run("authz", async () => "REM-only-task-result", OWNER_UID);
      await taskDone(t.id);
      ctx.headers["x-authz-task"] = t.id;
    },
    invoke: async () => {
      const id = ctx.headers["x-authz-task"];
      return (await route("@/app/api/tasks/[id]/route", "GET")())(request(`/api/tasks/${id}`), params({ id }));
    },
  },
  {
    id: "POST /api/playlists/[id]/tracks",
    file: "src/app/api/playlists/[id]/tracks/route.ts",
    kind: "route",
    gate: "const user = await requireRouteTabUser(req);",
    does: "reads one playlist's snapshot from Spotify with Rem's grant; re-fetches and rewrites its cached tracks when changed, or when the client sends no snapshot or Spotify reports none",
    cells: userCells("requireRouteTabUser: no session → 401 with the signed-out marker before any read"),
    invoke: async (p) =>
      (await route("@/app/api/playlists/[id]/tracks/route", "POST")())(
        request(`/api/playlists/${REM_PLAYLIST}/tracks`, { method: "POST", headers: fromPageOf(p), body: { snapshot: "old" } }),
        params({ id: REM_PLAYLIST }),
      ),
  },
  {
    id: "POST /api/playlists/sync",
    file: "src/app/api/playlists/sync/route.ts",
    kind: "route",
    gate: "const user = await requireRouteTabUser(req);",
    does: "starts a full library scan with Rem's grant as a background task, unless a Spotify cooldown is live, the store synced within 2 h, or the budget is in freeze with a store synced before (each answered as skipped); rewrites playlists, playlist_tracks, saved_tracks",
    cells: userCells("requireRouteTabUser: no session → 401 with the signed-out marker before any read"),
    invoke: async (p) => (await route("@/app/api/playlists/sync/route", "POST")())(request("/api/playlists/sync", { method: "POST", headers: fromPageOf(p) })),
  },
  {
    id: "GET /api/cron/sync",
    file: "src/app/api/cron/sync/route.ts",
    kind: "route",
    gate: "if (!caller) return { status: 401",
    gateFile: "src/lib/sync/tick.ts",
    does: "the tick, at most one per 45 s whoever calls (app_meta.tick_at): the claim of every due user, each one's /me/player probe and, when the policy says so, a recently-played harvest with that user's own grant into their own plays; one library rescan; the daily chores when daily_at is over 26 h old",
    cells: cronCells(
      {
        vercelCron: { target: "allow", rule: "Bearer $CRON_SECRET → the tick (vercel.json, 07:00 UTC)" },
        cronjobOrg: {
          target: "allow",
          rule: "Bearer $CRON_SECRET_EXT → the tick, after the reply; the reply is a bare {\"ok\":true}, never the outcome or the owner alarm (PLAN §7.2 step 0)",
          finding: "F10",
        },
      },
      R.cronCaller,
    ),
    invoke: async () => (await route("@/app/api/cron/sync/route", "GET")())(request("/api/cron/sync")),
  },
  {
    id: "GET /api/cron/usage-check",
    reaches: false,
    file: "src/app/api/cron/usage-check/route.ts",
    kind: "route",
    gate: "if (!cronAuthorized(req)) {",
    does: "runUsageCheck: Turso's org usage with TURSO_PLATFORM_TOKEN and yesterday's reconciliation into the read-cost ledger (no per-user data)",
    cells: cronCells({ cronjobOrg: EXT_TRIPWIRE }),
    invoke: async () => (await route("@/app/api/cron/usage-check/route", "GET")())(request("/api/cron/usage-check")),
  },
  {
    id: "GET /api/cron/daily",
    file: "src/app/api/cron/daily/route.ts",
    kind: "route",
    gate: "if (!cronAuthorized(req)) {",
    does: "the daily chores (daily-chores.ts): recompute all-time totals, rebuild the Home payload, prune api_log and client_metrics, the played_at check, the usage check; Phase 4a's deletion retries, day 4 of revoked, the invite expiry, the sweeps, the cron-job.org jobs",
    cells: cronCells({
      vercelCron: { target: "allow", rule: "Bearer $CRON_SECRET → the chores (vercel.json, 09:00 UTC)" },
      cronjobOrg: EXT_TRIPWIRE,
    }),
    invoke: async () => (await route("@/app/api/cron/daily/route", "GET")())(request("/api/cron/daily")),
  },
  // The approver (lane 71775): the Zenbook's approver holds APPROVER_SECRET, which no principal
  // here carries; `before` sets it so each call meets the header check (401), not the unset 503.
  // The right-secret path, the 503 and what the answer holds: lane71775-approver-api.test.ts.
  {
    id: "GET /api/admin/requests",
    reaches: false,
    file: "src/app/api/admin/requests/route.ts",
    kind: "route",
    gate: "const refused = approverRefusal(req);",
    does: "the approver's list: the join requests in one state, as their id, name, e-mail, time and state; no users, token or listening row",
    cells: approverCells(),
    before: async () => {
      process.env.APPROVER_SECRET = APPROVER_TEST_SECRET;
    },
    invoke: async () => (await route("@/app/api/admin/requests/route", "GET")())(request("/api/admin/requests?state=pending")),
  },
  {
    id: "POST /api/admin/requests/[id]",
    reaches: false,
    file: "src/app/api/admin/requests/[id]/route.ts",
    kind: "route",
    gate: "const refused = approverRefusal(req);",
    does: "the approver's move on one join request (allowlisted, allowlist_blocked, approve, which provisions the friend's database; rem_ok and reject only under APPROVAL_CHANNEL email); answers the request's id and state",
    cells: approverCells(),
    before: async () => {
      process.env.APPROVER_SECRET = APPROVER_TEST_SECRET;
    },
    invoke: async () =>
      (await route("@/app/api/admin/requests/[id]/route", "POST")())(
        request("/api/admin/requests/aaaaaaaaaaaa", { method: "POST", body: { action: "rem_ok" } }),
        params({ id: "aaaaaaaaaaaa" }),
      ),
  },
  {
    id: "GET /api/cron/store-bench",
    reaches: false,
    file: "src/app/api/cron/store-bench/route.ts",
    kind: "route",
    gate: "if (!cronAuthorized(req)) {",
    does: "timed reads of the core or telemetry store; the reply names the store's host, never a token",
    cells: cronCells({ cronjobOrg: EXT_TRIPWIRE }),
    invoke: async () => (await route("@/app/api/cron/store-bench/route", "GET")())(request("/api/cron/store-bench")),
  },
  {
    id: "GET /api/cron/health",
    reaches: false,
    file: "src/app/api/cron/health/route.ts",
    kind: "route",
    gate: "if (!cronCaller(req.headers.get(\"authorization\"))) {",
    does: "the hourly health check: the owner's capture health, the daily stamp, the pace verdict, isolation events, the budget mode and the CPU meter's last write; replies ok/reasons/unchecked and nothing about anyone's listening",
    cells: cronCells(
      {
        vercelCron: { target: "allow", rule: "cronCaller(): Bearer $CRON_SECRET (src/lib/cron-auth.ts)" },
        zenbookPinger: { target: "allow", rule: "cronCaller(): Bearer $CRON_SECRET (src/lib/cron-auth.ts)" },
        cronjobOrg: { target: "allow", rule: "cronCaller(): Bearer $CRON_SECRET_EXT opens this route and /api/cron/sync only (PLAN §5.5)" },
      },
      R.cronCaller,
    ),
    invoke: async () => (await route("@/app/api/cron/health/route", "GET")())(request("/api/cron/health")),
  },
  {
    id: "POST /api/cron/lease",
    reaches: false,
    file: "src/app/api/cron/lease/route.ts",
    kind: "route",
    gate: "if (!deps.authorized(authorization)) return { status: 401",
    gateFile: "src/lib/tick-lease.ts",
    does: "the Zenbook tick worker's credential lease (lane 71797): a 2-hour store token and the asked users' current access tokens, never a refresh token; only users the claim's rule leases; every call logged",
    cells: cronCells(
      {
        vercelCron: { target: "deny", rule: "leaseAuthorized(): CRON_SECRET never opens the lease → 401" },
        zenbookPinger: { target: "deny", rule: "leaseAuthorized(): CRON_SECRET never opens the lease → 401" },
        cronjobOrg: { target: "deny", rule: "leaseAuthorized(): CRON_SECRET_EXT never opens the lease → 401" },
      },
      "leaseAuthorized() (src/lib/cron-auth.ts) reads only `Authorization: Bearer $TICK_SECRET`, timing-safe, unset or equal to a cron secret matching nobody",
    ),
    invoke: async () => (await route("@/app/api/cron/lease/route", "POST")())(request("/api/cron/lease", { method: "POST", body: {} })),
  },
  {
    id: "POST /api/cron/probe",
    reaches: false,
    file: "src/app/api/cron/probe/route.ts",
    kind: "route",
    gate: "if (cronCaller(req.headers.get(\"authorization\")) !== \"zenbook\") {",
    does: "the planted probe: forges one cache entry under a uid's key stamped with another uid, then reads it back so exactly one isolation event results; reads no user data",
    cells: cronCells({
      vercelCron: { target: "allow", rule: "cronCaller(): Bearer $CRON_SECRET (the Zenbook's secret, which Vercel's cron also carries)" },
      zenbookPinger: { target: "allow", rule: "cronCaller(): Bearer $CRON_SECRET" },
      cronjobOrg: { target: "deny", rule: "CRON_SECRET_EXT may tick and ask for health, never raise an alarm: cronCaller() answers ext → 401" },
    }),
    // An empty body: the gate is what is mapped; a valid one would forge a cache entry under Rem's key.
    invoke: async () => (await route("@/app/api/cron/probe/route", "POST")())(request("/api/cron/probe", { method: "POST", body: {} })),
  },
  {
    id: "POST /api/join",
    file: "src/app/api/join/route.ts",
    kind: "route",
    gate: null,
    does: "the request form's POST: stores one request (e-mail, name, terms version) in the app database through createJoinRequest and sets the signed request cookie; 303 back to /join; a cross-site post gets 403 with nothing read or stored, and an address that already has an open request gets the same 303 with a decoy cookie that names no request (lane 71760), unless the browser's own signed cookie already names that address's request, which it keeps (lane 72094 review); every post carrying a valid cookie first reads that one request (requestState)",
    cells: publicCells("public: a friend's first visit, no session; createJoinRequest bounds it in SQL and SIGNUPS=owner shuts it; it creates no database and reads no user data"),
    invoke: async () =>
      (await route("@/app/api/join/route", "POST")())(
        request("/api/join", {
          method: "POST",
          body: new URLSearchParams({ email: "x@example.test", name: "", agree: "on" }).toString(),
          headers: { "content-type": "application/x-www-form-urlencoded" },
        }),
      ),
  },
  {
    id: "GET /api/join/link",
    file: "src/app/api/join/link/route.ts",
    kind: "route",
    gate: null,
    does: "the join link: a token whose hash opens one approved, unclaimed, live invite sets the request cookie; one whose request is claimed by a live account goes to /login (lane 72732); anything else goes back to /join; reads no user data",
    cells: publicCells("public: the token is the capability (only its hash is stored); an unknown one is sent back to /join with nothing set"),
    invoke: async () =>
      (await route("@/app/api/join/link/route", "GET")())(request(`/api/join/link?t=${"A".repeat(43)}`)),
  },
  // Auth.js
  {
    id: "GET /api/auth/session",
    reaches: false,
    file: "src/app/api/auth/[...nextauth]/route.ts",
    kind: "auth",
    gate: "async session({ session, token }) {",
    gateFile: "src/lib/auth.ts",
    does: "answers the cookie's own session (name, email, expiry, error; never a token) and re-issues the cookie with a fresh 30 days",
    cells: SESSION_CELLS,
    refused: sessionBodyRefused,
    invoke: async () => authRoute("GET", "/api/auth/session"),
  },
  {
    id: "POST /api/auth/session",
    reaches: false,
    file: "src/app/api/auth/[...nextauth]/route.ts",
    kind: "auth",
    gate: "async session({ session, token }) {",
    gateFile: "src/lib/auth.ts",
    does: "Auth.js's session update (CSRF-checked): the jwt callback takes no `trigger` and drops the posted data, so it answers and re-issues exactly as GET /api/auth/session does",
    cells: SESSION_CELLS,
    refused: sessionBodyRefused,
    invoke: async () => {
      const token = await csrf();
      return authRoute("POST", "/api/auth/session", {
        body: JSON.stringify({ csrfToken: token, data: { uid: "authz-posted" } }),
        headers: { "content-type": "application/json" },
      });
    },
  },
  {
    id: "GET /api/auth/csrf",
    file: "src/app/api/auth/[...nextauth]/route.ts",
    kind: "auth",
    gate: null,
    does: "issues Auth.js's CSRF token and cookie",
    cells: publicCells("public: Auth.js's double-submit token"),
    invoke: async () => authRoute("GET", "/api/auth/csrf"),
  },
  {
    id: "GET /api/auth/providers",
    file: "src/app/api/auth/[...nextauth]/route.ts",
    kind: "auth",
    gate: null,
    does: "lists the configured provider (Spotify)",
    cells: publicCells("public: provider metadata"),
    invoke: async () => authRoute("GET", "/api/auth/providers"),
  },
  {
    id: "GET /api/auth/signin",
    file: "src/app/api/auth/[...nextauth]/route.ts",
    kind: "auth",
    gate: null,
    does: "redirects to /login with the callbackUrl (pages.signIn, src/lib/auth.ts); reads and writes nothing",
    cells: publicCells("public: a redirect to the sign-in page"),
    invoke: async () => authRoute("GET", "/api/auth/signin"),
  },
  {
    id: "GET /api/auth/signout",
    file: "src/app/api/auth/[...nextauth]/route.ts",
    kind: "auth",
    gate: null,
    does: "renders Auth.js's sign-out confirmation page (no signOut page is configured), whose form posts to POST /api/auth/signout; reads and writes nothing",
    cells: publicCells("public: static HTML; the sign-out itself is the CSRF-checked POST"),
    invoke: async () => authRoute("GET", "/api/auth/signout"),
  },
  {
    id: "GET /api/auth/error",
    file: "src/app/api/auth/[...nextauth]/route.ts",
    kind: "auth",
    gate: null,
    does: "redirects to /login?error=<code> (pages.error, src/lib/auth.ts); reads and writes nothing",
    cells: publicCells("public: a redirect to the sign-in page with the error code"),
    invoke: async () => authRoute("GET", "/api/auth/error?error=AccessDenied"),
  },
  {
    id: "GET /api/auth/verify-request",
    file: "src/app/api/auth/[...nextauth]/route.ts",
    kind: "auth",
    gate: null,
    does: "renders Auth.js's check-your-email page (no verifyRequest page is configured; the app has no email provider); reads and writes nothing",
    cells: publicCells("public: static HTML"),
    invoke: async () => authRoute("GET", "/api/auth/verify-request"),
  },
  {
    id: "GET /api/auth/webauthn-options",
    file: "src/app/api/auth/[...nextauth]/route.ts",
    kind: "auth",
    gate: null,
    does: "no WebAuthn provider is configured, so Auth.js answers every caller with a redirect to /login?error=Configuration; reads and writes nothing",
    cells: publicCells("public: the configuration error, the same for everyone"),
    invoke: async () => authRoute("GET", "/api/auth/webauthn-options"),
  },
  {
    id: "POST /api/auth/signin/spotify",
    file: "src/app/api/auth/[...nextauth]/route.ts",
    kind: "auth",
    gate: null,
    does: "starts OAuth: state and PKCE cookies, a redirect to accounts.spotify.com",
    cells: publicCells("public: anyone may start a sign-in; the callback decides"),
    invoke: async () => {
      const token = await csrf();
      return authRoute("POST", "/api/auth/signin/spotify", {
        body: new URLSearchParams({ csrfToken: token, callbackUrl: "/home" }).toString(),
        headers: { "content-type": "application/x-www-form-urlencoded" },
      });
    },
  },
  {
    id: "GET /api/auth/callback/spotify",
    file: "src/app/api/auth/[...nextauth]/route.ts",
    kind: "auth",
    gate: "const o = await resolveSignIn(profile ?? {}, Date.now(), rid);",
    gateFile: "src/lib/auth.ts",
    does: "finishes OAuth: exchanges the code, reads /v1/me uncached-by-design, runs signIn (the app database by account_id, under SIGNUPS), writes the token row, sets the session cookie",
    cells: CALLBACK_CELLS,
    refused: callbackRefused,
    invoke: async (p) => {
      const person = PERSON[p];
      return person ? oauthCallback(person) : oauthCallback("REM", false);
    },
  },
  {
    id: "POST /api/auth/callback/spotify",
    file: "src/app/api/auth/[...nextauth]/route.ts",
    kind: "auth",
    // the same signIn as the GET, production's resolveSignIn (lane 71710; main gated on isOwnerSignIn)
    gate: "const o = await resolveSignIn(profile ?? {}, Date.now(), rid);",
    gateFile: "src/lib/auth.ts",
    does: "the GET callback by POST: Auth.js runs the same callback on the URL's code and state (Spotify's provider is not form_post), with the same signIn, token write and cookie",
    cells: CALLBACK_CELLS,
    refused: callbackRefused,
    invoke: async (p) => {
      const person = PERSON[p];
      return person ? oauthCallback(person, true, "POST") : oauthCallback("REM", false, "POST");
    },
  },
  {
    id: "POST /api/auth/signout",
    file: "src/app/api/auth/[...nextauth]/route.ts",
    kind: "auth",
    gate: null,
    does: "deletes this browser's session cookie (CSRF-checked); touches no store row",
    cells: publicCells("public: only clears the caller's own cookie"),
    invoke: async () => {
      const token = await csrf();
      return authRoute("POST", "/api/auth/signout", {
        body: new URLSearchParams({ csrfToken: token, callbackUrl: "/login" }).toString(),
        headers: { "content-type": "application/x-www-form-urlencoded" },
      });
    },
  },

  // Server actions: actions.ts
  {
    id: "action login",
    file: "src/app/(app)/actions.ts",
    kind: "action",
    gate: null,
    does: "starts OAuth (signIn('spotify')): a redirect to accounts.spotify.com",
    cells: publicCells("public: starting a sign-in reads and writes nothing"),
    invoke: async () => action("login"),
  },
  {
    id: "action logout",
    file: "src/app/(app)/actions.ts",
    kind: "action",
    gate: "const g = logOutGate(await auth());",
    does: "bumps the gated user's session_epoch and deletes their token row (account.ts, awaited), then this browser's cookie; /signed-out",
    cells: (() => {
      const refused: Cell = {
        target: "deny",
        rule: "the session gate refuses → logOutFrom ends nothing; only this browser's cookie is cleared (→ /signed-out)",
      };
      return {
        anon: refused,
        rem: {
          target: "allow",
          rule: "the owner logging out: every session ended (epoch + 1) and his token row deleted, which stops capture (RULINGS Oct 15 1:33 PM)",
        },
        friendA: { ...refused, target: "isolated" },
        friendB: { ...refused, target: "isolated" },
        revoked: refused,
        vercelCron: refused,
        zenbookPinger: refused,
        zenbookRecorder: refused,
        cronjobOrg: refused,
        staleSecret: refused,
        staleLogout: { target: "deny", rule: "the identity read refuses the copy (its epoch moved at the first Log out); nothing left to end" },
        forged: refused,
      } satisfies Record<Principal, Cell>;
    })(),
    refused: signedOutOnly,
    watch: remSessionState,
    invoke: async (p) => action("logout", logoutForm(pageUidOf(p))),
  },
  {
    id: "action disconnectAction",
    file: "src/app/(app)/actions.ts",
    kind: "action",
    gate: "const g = gateFromSession(await auth());",
    does: "removes the gated user's account through the deletion job (account.ts disconnect): the typed word, never the admin",
    cells: userCells("the session gate refuses → { ok: false } before anything is read", {
      rem: {
        target: "deny",
        rule: "decision 21 as ruled: nothing deletes Rem's data; disconnect() refuses the admin before the deletion job, with the word typed",
      },
      friendA: { target: "isolated", rule: "a friend's own account only (the job takes only the caller's uid's databases, `lb-u-<uid>` and a restore's `lb-u-<uid>-r<N>`); the harness runs SIGNUPS=owner, so the identity read refuses the cookie" },
      friendB: { target: "isolated", rule: "a friend's own account only (the job takes only the caller's uid's databases, `lb-u-<uid>` and a restore's `lb-u-<uid>-r<N>`); the harness runs SIGNUPS=owner, so the identity read refuses the cookie" },
    }),
    watch: remSessionState,
    invoke: async () => {
      const fd = new FormData();
      fd.set("confirm", "disconnect");
      // The uid the page renders for the session (disconnect-form.tsx), as the form posts it.
      const uid = (await (await import("@/lib/auth")).auth().catch(() => null))?.uid;
      if (uid) fd.set("uid", uid);
      return action("disconnectAction", fd);
    },
  },
  ...(
    [
      ["mergeAction", "creates a playlist from several on Rem's account; records it in playlists", [REM_PLAYLIST, "rem-pl-2"]],
      ["saveQueueAction", "reads Rem's queue and saves it as a new playlist; records it", []],
      ["subtractPreviewAction", "reads cached (or live) tracks of the named playlists; returns the set difference", [REM_PLAYLIST, [{ id: "rem-pl-2", name: "other" }]]],
      ["saveCompareDiffAction", "creates a playlist on Rem's account from the given uris; records it", ["authz", ["spotify:track:rem-t1"]]],
      ["addToQueueAction", "adds a track to Rem's playback queue", ["spotify:track:rem-t1"]],
      ["playTrackAction", "starts a track on Rem's active device", ["spotify:track:rem-t1"]],
      ["playFromPlaylistAction", "starts a playlist at a track on Rem's device", [REM_PLAYLIST, "spotify:track:rem-t1"]],
      ["saveToLikedAction", "saves a track to Rem's Liked Songs", ["rem-t1"]],
      ["removeFromPlaylistAction", "removes a track from one of Rem's playlists; rewrites the cached copy", [REM_PLAYLIST, "spotify:track:rem-t1", 0]],
      ["playerSetPlayingAction", "pauses or resumes Rem's playback", [true]],
      ["playPlaylistTrackAction", "plays a track within a playlist on Rem's device", [REM_PLAYLIST, "spotify:track:rem-t1"]],
      ["resumePlaylistAction", "reads the playlist's cached order and Rem's plays in it; starts playback after the last one", [REM_PLAYLIST]],
    ] as const
  ).map(
    ([name, does, args]): Entry => ({
      id: `action ${name}`,
      file: "src/app/(app)/actions.ts",
      kind: "action",
      gate: "const user = await requireTabUser(pageUid);",
      reaches: true,
      does,
      cells: userCells("requireTabUser: no session → { ok: false } before any read"),
      invoke: async (p) => pageAction(p, name, ...(args as readonly unknown[])),
    }),
  ),
  {
    id: "action startCleanAction",
    file: "src/app/(app)/actions.ts",
    kind: "action",
    gate: "const user = await requireTabUser(pageUid);",
    does: "dedupes a playlist into a new one on Rem's account (and a backup); takes a clean:<id> lock; a background reconcile task",
    cells: userCells("requireTabUser: no session → { ok: false } before any read"),
    // Clean refuses until the library's first full scan has stamped library_synced_at (lane 71740
    // A7), and the seed leaves the library stale on purpose, so this entry stamps Rem's before the
    // snapshot: an allowed call then reaches Clean's work, as it does for the real Rem.
    before: async () => {
      const db = await import("@/lib/db");
      const { mintUid } = await import("@/lib/identity");
      await db.forUserAt(mintUid(OWNER_UID as string), "lazyboy").setLibrarySyncedAt();
    },
    invoke: async (p) => pageAction(p, "startCleanAction", REM_PLAYLIST),
  },
  {
    id: "action trackMenuAction",
    file: "src/app/(app)/actions.ts",
    kind: "action",
    gate: "const user = await requireTabUser(pageUid);",
    does: "looks a track up by name and artist in Rem's library, with the playlists that hold it",
    cells: userCells("requireTabUser: no session → { ok: false } before any read"),
    invoke: async (p) => pageAction(p, "trackMenuAction", "REM-only-song-1", "REM-only-artist"),
  },

  // Server actions: history-actions.ts
  ...(
    [
      ["dockDataAction", "reads every stored playlist, me_id, the clean-backup preference and the sync stamp", []],
      ["dayTracksAction", "reads one day's plays", [REM_DAY]],
      ["dailyStatsAction", "reads per-day play counts for every day; any width but the one Home sends is refused (PLAN §6.6)", [DAILY_STATS_DAYS]],
      ["allTimePlaysAction", "reads the 300 most-played tracks", []],
      ["searchPlaysAction", "LIKE-searches every play by name or artist, ten a minute per user", ["REM"]],
    ] as const
  ).map(
    ([name, does, args]): Entry => ({
      id: `action ${name}`,
      file: "src/app/(app)/history-actions.ts",
      kind: "action",
      gate: "const user = await requireActionUser();",
      does,
      cells: userCells("gatedRead(): requireActionUser refused → an empty answer before any read"),
      invoke: async () => historyAction(name, ...(args as readonly unknown[])),
    }),
  ),
  {
    id: "action refreshHistoryAction",
    file: "src/app/(app)/history-actions.ts",
    kind: "action",
    gate: "const user = await requireActionUser();",
    does: "re-reads the strip, the all-time totals, the visible day and the plays the client's index is missing from Rem's store; no Spotify call (decision 15)",
    cells: userCells("gated(): requireActionUser refused → NO_REFRESH before any read"),
    invoke: async () => historyAction("refreshHistoryAction", "latest", 14, null),
  },

  // Pages and layouts
  {
    id: "page /home",
    file: "src/app/(app)/home/page.tsx",
    kind: "page",
    gate: "const user = await requirePageUser();",
    does: "renders the day strip, all-time card and the opening day's rows from the Home payload",
    cells: userCells("requirePageUser: no session → redirect('/login') before any read"),
    invoke: async () => (await import("@/app/(app)/home/page")).default(),
  },
  {
    id: "page /playlists",
    file: "src/app/(app)/playlists/page.tsx",
    kind: "page",
    gate: "(await requirePageUser())",
    does: "renders every stored playlist and the unique-song count",
    cells: userCells("requirePageUser: no session → redirect('/login') before any read"),
    invoke: async () => (await import("@/app/(app)/playlists/page")).default(),
  },
  {
    id: "page /playlists/[id]",
    file: "src/app/(app)/playlists/[id]/page.tsx",
    kind: "page",
    gate: "const { uid } = await requirePageUser();",
    does: "renders one playlist's cached tracks; a cold playlist is fetched with Rem's grant and cached; for a tab opened as someone else, reads nothing and reloads it (tabIsTheirs)",
    cells: userCells("requirePageUser: no session → redirect('/login') before any read"),
    invoke: async () => (await import("@/app/(app)/playlists/[id]/page")).default(params({ id: REM_PLAYLIST })),
  },
  {
    id: "page /usage",
    file: "src/app/(app)/usage/page.tsx",
    kind: "page",
    gate: "if (!user.admin) notFound();",
    does: "renders the admin's page: capture health, the budget, per-page timings, the Spotify call breakdown, the recently-played quota, the rows-read ledger",
    cells: userCells("requirePageUser: no session → redirect('/login') before any read", {
      friendA: { target: "deny", rule: "requirePageUser refuses a uid that is not OWNER_UID; past it, /usage is the admin's (notFound() otherwise)" },
      friendB: { target: "deny", rule: "requirePageUser refuses a uid that is not OWNER_UID; past it, /usage is the admin's (notFound() otherwise)" },
    }),
    invoke: async () => (await import("@/app/(app)/usage/page")).default(),
  },
  // Lane 71796 (A1): Rem's decisions on join requests, behind his session and the admin flag.
  {
    id: "page /admin/requests",
    reaches: false,
    file: "src/app/(app)/admin/requests/page.tsx",
    kind: "page",
    gate: "if (!user.admin) notFound();",
    does: "renders the admin's list of open join requests (name, e-mail) with Approve, Added and Decline",
    cells: userCells("requirePageUser: no session → redirect('/login') before any read", {
      friendA: { target: "deny", rule: "requirePageUser refuses a uid that is not OWNER_UID; past it, /admin/requests is the admin's (notFound() otherwise)" },
      friendB: { target: "deny", rule: "requirePageUser refuses a uid that is not OWNER_UID; past it, /admin/requests is the admin's (notFound() otherwise)" },
    }),
    invoke: async () => (await import("@/app/(app)/admin/requests/page")).default(),
  },
  {
    id: "action decideRequestAction",
    reaches: false,
    file: "src/app/(app)/admin/requests/actions.ts",
    kind: "action",
    gate: "if (!gate.admin) return { ok: false, error: admin(\"AD12\") };",
    does: "Rem's Approve, Added or Decline on one join request (admin-requests.ts); Added provisions the friend's database as the approval does",
    cells: userCells("the session gate refuses → { ok: false } before anything is read", {
      friendA: { target: "deny", rule: "requireActionUser refuses a uid that is not OWNER_UID; past it, the admin flag answers { ok: false }" },
      friendB: { target: "deny", rule: "requireActionUser refuses a uid that is not OWNER_UID; past it, the admin flag answers { ok: false }" },
    }),
    refused: adminActionRefused,
    invoke: async (p) => {
      const mod = await import("@/app/(app)/admin/requests/actions");
      return mod.decideRequestAction(pageUidOf(p), "aaaaaaaaaaaa", "decline");
    },
  },
  {
    id: "action joinLinkAction",
    reaches: false,
    file: "src/app/(app)/admin/requests/actions.ts",
    kind: "action",
    gate: "if (!gate.admin) return { ok: false, error: admin(\"AD12\") };",
    does: "a join link for one approved, unclaimed request (admin-requests.ts mintJoinLink): its hash replaces the request's join_hash; answers the link's path",
    cells: userCells("the session gate refuses → { ok: false } before anything is read", {
      friendA: { target: "deny", rule: "requireActionUser refuses a uid that is not OWNER_UID; past it, the admin flag answers { ok: false }" },
      friendB: { target: "deny", rule: "requireActionUser refuses a uid that is not OWNER_UID; past it, the admin flag answers { ok: false }" },
    }),
    refused: adminActionRefused,
    invoke: async (p) => {
      const mod = await import("@/app/(app)/admin/requests/actions");
      return mod.joinLinkAction(pageUidOf(p), "aaaaaaaaaaaa");
    },
  },
  {
    id: "page /disconnect",
    reaches: false,
    file: "src/app/(app)/disconnect/page.tsx",
    kind: "page",
    gate: "const gate = await requirePageUser();",
    does: "the export button and the typed word for a friend; for the admin, a note that his account is never deleted and Log out only",
    cells: userCells("requirePageUser: no session → redirect('/login') before any read", {
      rem: { target: "allow", rule: "Rem's page: Log out only (decision 21 as ruled)" },
    }),
    invoke: async () => (await import("@/app/(app)/disconnect/page")).default(),
  },
  {
    id: "page /friends",
    reaches: false,
    file: "src/app/(app)/friends/page.tsx",
    kind: "page",
    gate: "const { uid } = await requirePageUser();",
    does: "reads the gated user's own friend rows (their pairs, code, Do not disturb, songs sent and received; app-db readFriendsView); nothing of a friend's library",
    cells: userCells("requirePageUser: no session → redirect('/login') before any read"),
    invoke: async () => (await import("@/app/(app)/friends/page")).default(),
  },
  // Server actions: friends/actions.ts (docs/FRIENDS.md §5). Only the gate's answer counts as a
  // refusal: past the gate, SIGNUPS=owner (the harness) answers "Friends are off right now." or
  // "You're not linked with this person.", the cross-user gate's own refusals, which
  // friends-cross.test.ts covers with three linked and unlinked users.
  ...(
    [
      ["createFriendCodeAction", "replaces the gated user's friend code (its keyed hash) under SIGNUPS=invite", ["Rem"]],
      ["redeemFriendCodeAction", "a pending link from the gated user to a code's maker, under SIGNUPS=invite", ["0123456789", "Rem"]],
      ["answerFriendAction", "accepts (with the asker's number) or declines a request made to the gated user", ["bbbbbbbbbbbb", "4071"]],
      ["removeFriendAction", "deletes the gated user's pair with another and the songs queued between them", ["bbbbbbbbbbbb"]],
      ["setDoNotDisturbAction", "the gated user's own friend_prefs row; on drops songs held for them", [true]],
      ["compareLibrariesAction", "cross.ts: the diff of the gated user's library and a linked friend's", ["bbbbbbbbbbbb"]],
      ["friendPlaylistsAction", "cross.ts: a linked friend's owned playlists' names and counts, and the gated user's", ["bbbbbbbbbbbb"]],
      ["comparePlaylistsAction", "cross.ts: the diff of one of the gated user's playlists and one a linked friend owns", ["bbbbbbbbbbbb", REM_PLAYLIST, "b-pl"]],
      ["saveFriendDiffAction", "cross.ts recomputes a diff; creates a playlist on the gated user's account", ["bbbbbbbbbbbb", { kind: "library" }, "onlyTheirs", "x"]],
      ["queueForFriendAction", "cross.ts: one of the gated user's songs held for a linked friend, sent with the friend's stored token", ["bbbbbbbbbbbb", { uri: "spotify:track:rem-t1", title: "t", artist: "a" }]],
      ["linkedFriendsAction", "the gated user's linked friends' uids and names", []],
    ] as const
  ).map(
    ([name, does, args]): Entry => ({
      id: `action ${name}`,
      file: "src/app/(app)/friends/actions.ts",
      kind: "action",
      gate: "const user = await requireActionUser();",
      reaches: false,
      does,
      cells: userCells("requireActionUser: no session → { ok: false, error: 'Not authenticated' } before any read"),
      refused: friendsActionRefused,
      invoke: async () => friendsAction(name, ...(args as readonly unknown[])),
    }),
  ),
  {
    id: "layout (app)",
    reaches: false,
    file: "src/app/(app)/layout.tsx",
    kind: "layout",
    gate: "const user = await requirePageUser();",
    does: "renders the chrome with the session's name and image and the uid for the browser's storage names; not a gate for its pages (SECURITY.md)",
    cells: userCells("requirePageUser: no session → redirect('/login')"),
    invoke: async () => (await import("@/app/(app)/layout")).default({ children: null }),
  },
  {
    id: "page /",
    file: "src/app/page.tsx",
    kind: "page",
    gate: "const g = await requireUser();",
    does: "redirects to /home; for a browser waiting to be let in (a request cookie, or back from Spotify's 403 or a refused form), its sign-up screen after the gate: the form, the waiting lines, the approved sign-in or the declined line, reading only the request its own signed cookie names (lane 72094)",
    cells: publicCells("public: no principal here holds a request cookie, so each gets the redirect to /home and nothing is read; a waiting browser's screen reads only its own request, after requireUser sends a live session to /home"),
    invoke: async () => (await import("@/app/page")).default({ searchParams: Promise.resolve({}) }),
  },
  {
    id: "page /login",
    file: "src/app/(auth)/login/page.tsx",
    kind: "page",
    gate: null,
    does: "the sign-in button; a live session is sent on to /home",
    cells: publicCells("public: the sign-in page"),
    invoke: async () => (await import("@/app/(auth)/login/page")).default({ searchParams: Promise.resolve({}) } as never),
  },
  {
    id: "page /join",
    file: "src/app/(auth)/join/page.tsx",
    kind: "page",
    gate: null,
    does: "redirects to / (with a form refusal's ?error= when / has a line for it); reads nothing (lane 72094)",
    cells: publicCells("public: a redirect, no read"),
    invoke: async () => (await import("@/app/(auth)/join/page")).default({ searchParams: Promise.resolve({}) }),
  },
  {
    id: "page /signed-out",
    file: "src/app/(auth)/signed-out/page.tsx",
    kind: "page",
    gate: null,
    does: "the page after Log out: recording stopped, how to resume; clears this browser's stores; a live session is sent on to /home",
    cells: publicCells("public: static text, no reads of user data (a live session is sent on to /home, lane 71786 F8)"),
    invoke: async () => (await import("@/app/(auth)/signed-out/page")).default(),
  },
  {
    id: "page /disconnected",
    file: "src/app/(auth)/disconnected/page.tsx",
    kind: "page",
    gate: null,
    does: "the page after Disconnect: remove the app at spotify.com/account/apps; clears this browser's stores; a live session is sent on to /home",
    cells: publicCells("public: static text, no reads of user data (a live session is sent on to /home, lane 71786 F8)"),
    invoke: async () => (await import("@/app/(auth)/disconnected/page")).default(),
  },
  {
    id: "page /reconnect",
    file: "src/app/(auth)/reconnect/page.tsx",
    kind: "page",
    gate: null,
    does: "decision 20's page for a dead Spotify grant: when recording stopped (the session's own last capture), then the sign-in; a live session is sent on to /home",
    cells: publicCells("public: the sign-in; a dead-grant session logOutGate allows sees its own last capture time, anyone else none (a live session is sent on to /home, lane 72732)"),
    invoke: async () => (await import("@/app/(auth)/reconnect/page")).default(),
  },
  {
    id: "page /privacy",
    file: "src/app/(legal)/privacy/page.tsx",
    kind: "page",
    gate: null,
    does: "the privacy policy; no session, no data",
    cells: publicCells("public by Spotify's terms §V (shown before sign-up)"),
    invoke: async () => (await import("@/app/(legal)/privacy/page")).default(),
  },
  {
    id: "page /terms",
    file: "src/app/(legal)/terms/page.tsx",
    kind: "page",
    gate: null,
    does: "the end-user terms; no session, no data",
    cells: publicCells("public by Spotify's terms §V (shown before sign-up)"),
    invoke: async () => (await import("@/app/(legal)/terms/page")).default(),
  },
  {
    id: "layout (legal)",
    file: "src/app/(legal)/layout.tsx",
    kind: "layout",
    gate: null,
    does: "the legal pages' frame; no session, no data",
    cells: publicCells("public"),
    invoke: async () => (await import("@/app/(legal)/layout")).default({ children: null }),
  },
  {
    id: "layout (root)",
    file: "src/app/layout.tsx",
    kind: "layout",
    gate: null,
    does: "html, fonts, the host canonicalizer; no session, no data",
    cells: publicCells("public"),
    invoke: async () => (await import("@/app/layout")).default({ children: null }),
  },
  {
    id: "page /kbtest",
    file: "src/app/kbtest/page.tsx",
    kind: "page",
    gate: "if (process.env.NODE_ENV === \"production\") notFound();",
    does: "a dev-only keyboard fixture over dummy rows",
    cells: Object.fromEntries(
      PRINCIPALS.map((p) => [p, { target: "deny", rule: "notFound() in production builds; dummy rows in dev" } as Cell]),
    ) as Record<Principal, Cell>,
    invoke: async () => {
      const env = process.env as Record<string, string | undefined>;
      const was = env.NODE_ENV;
      env.NODE_ENV = "production";
      try {
        return (await import("@/app/kbtest/page")).default();
      } finally {
        env.NODE_ENV = was;
      }
    },
  },
];
