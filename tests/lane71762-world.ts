// Lane 71762: lane 71716 five-user rehearsal world (dc614080), brought to the P2/P3 port line (fix/71730-port): Rem and five
// friends, each a browser with its own cookie jar, one scripted Spotify that answers per bearer and
// plays each person's own listening day, and a scripted Turso Platform API over the local files.
// Every app path runs for real: the /join route, scripts/invite.mjs, Auth.js's OAuth callback with
// src/lib/auth.ts's callbacks, the tick's production wiring (liveTickDeps), the gated routes and
// pages, the deletion job. Test files import ./lane71762-env first, then mock next/headers,
// next/server and @libsql/client with the factories below.
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes as cryptoRandom } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createClient, type Client } from "@libsql/client";
import { vi } from "vitest";
import { DIR } from "./lane71762-env";

// ── Browsers: one cookie jar each, carried through async work by AsyncLocalStorage ──────────────
export class Browser {
  jar = new Map<string, string>();
  /** Request headers every request from this browser (or tab) carries, e.g. x-sync: load. */
  extra = new Map<string, string>();
  constructor(readonly name: string) {}
  /** A second tab of this browser: the same cookie jar, its own extra headers. */
  tab(name: string): Browser {
    const t = new Browser(name);
    t.jar = this.jar;
    return t;
  }
}
const als = new AsyncLocalStorage<Browser>();
const nobody = new Browser("nobody");
const jar = () => (als.getStore() ?? nobody).jar;
export const inBrowser = <T>(b: Browser, fn: () => Promise<T>): Promise<T> => als.run(b, fn);

export const afterQueue: Promise<unknown>[] = [];
export async function flushAfter(): Promise<void> {
  while (afterQueue.length) await Promise.allSettled(afterQueue.splice(0));
}

export function requestHeaders(extra: Record<string, string> = {}): Headers {
  const h = new Headers({ host: "127.0.0.1:3000", "x-forwarded-proto": "http", ...Object.fromEntries((als.getStore() ?? nobody).extra), ...extra });
  const j = [...jar()].map(([k, v]) => `${k}=${v}`).join("; ");
  if (j) h.set("cookie", j);
  return h;
}

export function nextHeadersMock() {
  const store = () => ({
    get: (n: string | { name: string }) => {
      const name = typeof n === "string" ? n : n.name;
      const value = jar().get(name);
      return value === undefined ? undefined : { name, value };
    },
    getAll: () => [...jar()].map(([name, value]) => ({ name, value })),
    has: (n: string) => jar().has(n),
    set: (...args: unknown[]) => {
      const [a, b, c] = args as [string | { name: string; value: string; maxAge?: number }, string?, { maxAge?: number }?];
      const name = typeof a === "string" ? a : a.name;
      const value = typeof a === "string" ? (b ?? "") : a.value;
      const maxAge = typeof a === "string" ? c?.maxAge : a.maxAge;
      if (maxAge === 0 || value === "") jar().delete(name);
      else jar().set(name, value);
    },
    delete: (n: string | { name: string }) => void jar().delete(typeof n === "string" ? n : n.name),
    toString: () => requestHeaders().get("cookie") ?? "",
  });
  return { headers: async () => requestHeaders(), cookies: async () => store(), draftMode: async () => ({ isEnabled: false }) };
}

export function nextServerMock(orig: Record<string, unknown>) {
  return {
    ...orig,
    after: (task: (() => unknown) | Promise<unknown>) => {
      afterQueue.push(
        Promise.resolve()
          .then(() => (typeof task === "function" ? task() : task))
          .catch(() => {}),
      );
    },
  };
}

export function absorbCookies(res: Response): void {
  for (const c of res.headers.getSetCookie()) {
    const [kv, ...attrs] = c.split(";");
    const i = kv.indexOf("=");
    const name = kv.slice(0, i);
    const value = kv.slice(i + 1);
    if (!value || attrs.some((a) => /max-age=0|expires=thu, 01 jan 1970/i.test(a.trim()))) jar().delete(name);
    else jar().set(name, value);
  }
}

export function request(p: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}): Request {
  return new Request(`http://127.0.0.1:3000${p}`, { method: init.method ?? "GET", headers: requestHeaders(init.headers), body: init.body });
}

// ── People ─────────────────────────────────────────────────────────────────────────────────────
export const PEOPLE = ["REM", "F1", "F2", "F3", "F4", "F5"] as const;
export type Person = (typeof PEOPLE)[number];
export const FRIENDS = ["F1", "F2", "F3", "F4", "F5"] as const;
export const REM_UID = process.env.OWNER_UID as string;
export const spotifyIdOf = (p: Person) => (p === "REM" ? "rem-spotify" : `${p.toLowerCase()}-spotify`);
export const accountOf = (p: Person) => `${p.toLowerCase()}-account`;
export const markerOf = (p: Person) => `${p}-only`;
export const MARKERS = PEOPLE.map(markerOf);

// ── The scripted Spotify ───────────────────────────────────────────────────────────────────────
export const TRACK_MS = 180_000;
/** Each person's listening day: sessions as [start minute of the UTC day, minutes long]. */
export const SESSIONS: Record<Person, [number, number][]> = {
  REM: [[7 * 60, 120], [18 * 60, 150]],
  F1: [[8 * 60, 90], [20 * 60, 60]],
  F2: [[5 * 60, 60], [12 * 60, 90]],
  F3: [[7 * 60 + 30, 75], [14 * 60, 60]],
  F4: [[9 * 60 + 30, 90], [16 * 60, 45]],
  F5: [[11 * 60, 120]],
};

export type SpotifyCall = { person: Person | "NOBODY"; method: string; path: string; t: number; status: number };

export const spotify = {
  calls: [] as SpotifyCall[],
  dayStart: 0,
  /** Persons whose refresh token Spotify refuses (invalid_grant). */
  dead: new Set<Person>(),
  /** Persons Spotify's dev mode refuses at /v1/me (not on the dashboard's User Management list). */
  notRegistered: new Set<Person>(),
  /** Persons whose /me/player never answers (until the request is aborted). */
  hangPlayer: new Set<Person>(),
  /** Persons whose recently-played answers 429 with this Retry-After (seconds). */
  rateLimited: new Map<Person, number>(),
  /** A delay before the token endpoint answers a code exchange (the race scenario). */
  codeDelayMs: 0,
  /** Everyone's player answers a track, whatever their day says (the now-playing reads). */
  forcePlaying: false,
  issued: 0,
};

function personOfBearer(bearer: string | null): Person | "NOBODY" {
  const m = bearer?.match(/^at-([A-Z0-9]+)-/);
  return m && (PEOPLE as readonly string[]).includes(m[1]) ? (m[1] as Person) : "NOBODY";
}

function trackJson(p: Person, n: number) {
  const id = `${p.toLowerCase()}-t${n}`;
  return {
    id,
    name: `${p}-only-song-${n}`,
    uri: `spotify:track:${id}`,
    duration_ms: TRACK_MS,
    artists: [{ name: `${p}-only-artist` }],
    album: { name: `${p}-only-album`, images: [] },
    type: "track",
  };
}

/** Plays of `p` that ended at or before `t` (epoch ms), newest first: [track number, ended at]. */
export function playsEndedBy(p: Person, t: number): [number, number][] {
  const out: [number, number][] = [];
  for (const [start, mins] of SESSIONS[p]) {
    const s0 = spotify.dayStart + start * 60_000;
    const count = Math.floor((mins * 60_000) / TRACK_MS);
    for (let i = 0; i < count; i++) {
      const end = s0 + (i + 1) * TRACK_MS;
      if (end <= t) out.push([(start + i) % 37, end]);
    }
  }
  return out.sort((a, b) => b[1] - a[1]);
}

function nowPlaying(p: Person, t: number): { n: number; progress: number } | null {
  if (spotify.forcePlaying) return { n: 1, progress: 1_000 };
  for (const [start, mins] of SESSIONS[p]) {
    const s0 = spotify.dayStart + start * 60_000;
    const count = Math.floor((mins * 60_000) / TRACK_MS);
    if (t >= s0 && t < s0 + count * TRACK_MS) {
      const i = Math.floor((t - s0) / TRACK_MS);
      return { n: (start + i) % 37, progress: t - s0 - i * TRACK_MS };
    }
  }
  return null;
}

function hang(init?: RequestInit): Promise<Response> {
  return new Promise((_, reject) => {
    const s = init?.signal;
    s?.addEventListener("abort", () => reject(s.reason ?? new Error("aborted")));
  });
}

async function spotifyFetch(url: string, init: RequestInit | undefined, method: string, headers: Headers): Promise<Response> {
  const t = Date.now();
  const auth = headers.get("authorization");
  const bearer = auth?.startsWith("Bearer ") ? auth.slice(7) : null;
  let code: string | null = null;
  let refreshToken: string | null = null;
  const body = init?.body;
  const form = body instanceof URLSearchParams ? body : typeof body === "string" && body.includes("=") ? new URLSearchParams(body) : null;
  if (form) {
    code = form.get("code");
    refreshToken = form.get("refresh_token");
  }
  const log = (person: Person | "NOBODY", p: string, status: number) => spotify.calls.push({ person, method, path: p, t, status });
  if (url.startsWith("https://accounts.spotify.com/api/token")) {
    const person = (code ? code.replace(/^code-/, "") : (refreshToken ?? "").replace(/^rt-/, "")) as Person;
    if (code && spotify.codeDelayMs) await new Promise((r) => setTimeout(r, spotify.codeDelayMs));
    if (!code && spotify.dead.has(person)) {
      log(person, "/api/token", 400);
      return Response.json({ error: "invalid_grant", error_description: "Refresh token revoked" }, { status: 400 });
    }
    log(person, "/api/token", 200);
    return Response.json({
      access_token: `at-${person}-${code ? "c" : "r"}${++spotify.issued}`,
      refresh_token: `rt-${person}`,
      expires_in: 3600,
      token_type: "Bearer",
      scope: "user-read-recently-played",
    });
  }
  const u = new URL(url);
  const p = u.pathname.replace(/^\/v1/, "");
  const person = personOfBearer(bearer);
  if (person === "NOBODY") {
    log(person, p, 401);
    return new Response("no token", { status: 401 });
  }
  if (p === "/me") {
    if (spotify.notRegistered.has(person)) {
      log(person, p, 403);
      return new Response("Check settings on developer.spotify.com/dashboard, the user may not be registered.", { status: 403 });
    }
    log(person, p, 200);
    return Response.json({ id: spotifyIdOf(person), account_id: accountOf(person), display_name: person, email: null, images: [], product: "premium" });
  }
  if (method !== "GET") {
    log(person, p, 200);
    return Response.json({ snapshot_id: "snap-after" });
  }
  if (p === "/me/player" || p === "/me/player/currently-playing") {
    if (spotify.hangPlayer.has(person)) {
      log(person, p, 0);
      return hang(init);
    }
    const np = nowPlaying(person, t);
    log(person, p, np ? 200 : 204);
    if (!np) return new Response(null, { status: 204 });
    return Response.json({ is_playing: true, progress_ms: np.progress, item: trackJson(person, np.n), context: null, currently_playing_type: "track", device: { id: `${person}-dev`, is_active: true } });
  }
  if (p === "/me/player/recently-played") {
    const ra = spotify.rateLimited.get(person);
    if (ra !== undefined) {
      log(person, p, 429);
      return new Response(JSON.stringify({ error: { status: 429, message: "API rate limit exceeded" } }), { status: 429, headers: { "Retry-After": String(ra) } });
    }
    log(person, p, 200);
    const items = playsEndedBy(person, t)
      .slice(0, 50)
      .map(([n, end]) => ({ track: trackJson(person, n), played_at: new Date(end).toISOString(), context: null }));
    return Response.json({ items, next: null, limit: 50 });
  }
  if (p === "/me/player/queue") {
    log(person, p, 200);
    return Response.json({ currently_playing: null, queue: [] });
  }
  if (p === "/me/playlists") {
    log(person, p, 200);
    const id = `${person.toLowerCase()}-pl-1`;
    return Response.json({
      items: [{ id, name: `${person}-only-playlist`, owner: { id: spotifyIdOf(person) }, images: [], tracks: { total: 3 }, items: { total: 3 }, snapshot_id: `${person.toLowerCase()}-snap-1` }],
      next: null,
      total: 1,
    });
  }
  if (p === "/me/tracks") {
    log(person, p, 200);
    return Response.json({ items: [1, 2].map((n) => ({ track: trackJson(person, 30 + n), added_at: "2026-01-01T00:00:00Z" })), next: null, total: 2 });
  }
  const pl = p.match(/^\/playlists\/([^/]+)(\/items|\/tracks)?$/);
  if (pl) {
    // Spotify answers a playlist id to anyone who can see it; each person's own is theirs.
    const own = pl[1].startsWith(`${person.toLowerCase()}-`);
    if (!own) {
      log(person, p, 404);
      return Response.json({ error: { status: 404, message: "Not found." } }, { status: 404 });
    }
    log(person, p, 200);
    if (pl[2]) return Response.json({ items: [1, 2, 3].map((n) => ({ track: trackJson(person, n), added_at: "2026-01-01T00:00:00Z" })), next: null, total: 3 });
    return Response.json({ id: pl[1], name: `${person}-only-playlist`, snapshot_id: `${person.toLowerCase()}-snap-1`, owner: { id: spotifyIdOf(person) }, images: [], tracks: { total: 3 }, items: { total: 3 } });
  }
  log(person, p, 404);
  return Response.json({ error: { status: 404, message: "unscripted" } }, { status: 404 });
}

// ── The scripted Turso Platform API, over the rehearsal's files ───────────────────────────────
export const turso = {
  dbs: new Map<string, { Hostname: string; group: string }>([["lazyboy-app", { Hostname: "lazyboy-app-remtbkv.example", group: "default" }]]),
  calls: [] as { method: string; path: string }[],
};
export const fileOfDb = (name: string) => (name === "lazyboy-app" ? (process.env.APP_DATABASE_URL as string) : `file:${path.join(DIR, `${name}.db`)}`);
const fileOfHost = (host: string) => fileOfDb(host.replace(/-remtbkv\.example$/, ""));

function removeDbFile(name: string): void {
  const f = fileOfDb(name).slice(5);
  for (const x of [f, `${f}-wal`, `${f}-shm`, `${f}-journal`]) if (existsSync(x)) rmSync(x);
}

async function tursoFetch(url: string, init: RequestInit | undefined, method: string): Promise<Response> {
  const p = url.replace("https://api.turso.tech/v1/organizations/remtbkv", "");
  turso.calls.push({ method, path: p });
  if (method === "GET" && p === "/databases") {
    return Response.json({ databases: [...turso.dbs].map(([Name, d]) => ({ Name, ...d })) });
  }
  const one = /^\/databases\/([^/?]+)$/.exec(p);
  if (method === "GET" && one) {
    const name = decodeURIComponent(one[1]);
    const d = turso.dbs.get(name);
    return d ? Response.json({ database: { Name: name, ...d } }) : Response.json({ error: "not found" }, { status: 404 });
  }
  if (method === "DELETE" && one) {
    const name = decodeURIComponent(one[1]);
    if (!turso.dbs.has(name)) return Response.json({ error: "not found" }, { status: 404 });
    removeDbFile(name);
    turso.dbs.delete(name);
    return Response.json({ database: name });
  }
  if (method === "POST" && p === "/databases") {
    const b = JSON.parse(String(init?.body));
    turso.dbs.set(b.name, { Hostname: `${b.name}-remtbkv.example`, group: b.group });
    return Response.json({ database: { Name: b.name, Hostname: `${b.name}-remtbkv.example` } });
  }
  if (method === "POST" && /\/auth\/tokens\?/.test(p)) return Response.json({ jwt: "jwt-test" });
  return Response.json({ error: "unscripted" }, { status: 500 });
}

/** The runtime's owner read (turso-platform.ts userDatabaseOwner) over the files: null when Turso
 *  has no database by that name, "" when it has no owner_uid, else the owner. The test files mock
 *  only this function; destroyUserDatabase runs as written, against tursoFetch. */
export async function fileOwner(dbName: string): Promise<string | null> {
  if (!turso.dbs.has(dbName)) return null;
  const c = createClient({ url: fileOfDb(dbName), intMode: "number" });
  try {
    const r = await c.execute("SELECT value FROM meta WHERE key = 'owner_uid'");
    return r.rows[0]?.value == null ? "" : String(r.rows[0].value);
  } catch {
    return "";
  } finally {
    c.close();
  }
}

// ── One fetch for the world ────────────────────────────────────────────────────────────────────
export function installFetch(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (url.startsWith("https://api.turso.tech/")) return tursoFetch(url, init, method);
      if (url.startsWith("https://accounts.spotify.com/") || url.startsWith("https://api.spotify.com/")) return spotifyFetch(url, init, method, headers);
      throw new Error(`lane71762 world: unexpected fetch ${method} ${url}`);
    }),
  );
}

// ── invite.mjs's dependencies, over the same files and Platform API ──────────────────────────
export const inviteLogs: string[] = [];
export function inviteDeps() {
  return {
    env: { TELEMETRY_DATABASE_URL: process.env.TELEMETRY_DATABASE_URL as string, LAZYBOY_ORIGIN: "http://127.0.0.1:3000" } as unknown as NodeJS.ProcessEnv,
    platformToken: () => "lane71762-platform-token",
    fetch: (url: string, init: RequestInit) => tursoFetch(url, init, (init.method ?? "GET").toUpperCase()),
    open: (url: string) => createClient({ url: url.startsWith("file:") ? url : fileOfHost(url.replace("https://", "")), intMode: "number" }),
    log: (s: string) => void inviteLogs.push(s),
    now: () => Date.now(),
    randomBytes: (k: number) => cryptoRandom(k),
    sleep: async () => {},
  };
}

// ── Auth.js's OAuth round trip, in the current browser ─────────────────────────────────────────
async function authRoute(method: "GET" | "POST", p: string, init: { body?: string; headers?: Record<string, string> } = {}) {
  const { GET, POST } = await import("@/app/api/auth/[...nextauth]/route");
  const { NextRequest } = await import("next/server");
  const res = await (method === "GET" ? GET : POST)(new NextRequest(request(p, { method, ...init })));
  absorbCookies(res);
  return res;
}

/** The dance up to Spotify's consent: CSRF, then the sign-in POST, whose redirect carries state. */
export async function startSignIn(): Promise<string> {
  const csrf = await authRoute("GET", "/api/auth/csrf");
  const token = ((await csrf.json()) as { csrfToken: string }).csrfToken;
  const res = await authRoute("POST", "/api/auth/signin/spotify", {
    body: new URLSearchParams({ csrfToken: token, callbackUrl: "/home" }).toString(),
    headers: { "content-type": "application/x-www-form-urlencoded" },
  });
  return new URL(res.headers.get("location") ?? "").searchParams.get("state") ?? "";
}

/** Spotify's redirect back with `person`'s code. Returns where the callback sent the browser. */
export async function finishSignIn(person: Person, state: string): Promise<string> {
  const res = await authRoute("GET", `/api/auth/callback/spotify?code=code-${person}&state=${encodeURIComponent(state)}`);
  return res.headers.get("location") ?? "";
}

export async function signIn(b: Browser, person: Person): Promise<string> {
  return inBrowser(b, async () => finishSignIn(person, await startSignIn()));
}

export const SESSION_COOKIE = "authjs.session-token";

/** The /join form's POST in browser `b`; answers the request id its signed cookie names. */
export async function fileJoinRequest(b: Browser, p: Person): Promise<string> {
  return inBrowser(b, async () => {
    const { POST } = await import("@/app/api/join/route");
    const body = new URLSearchParams({ email: `${p.toLowerCase()}@example.test`, name: p, agree: "on" }).toString();
    const res = await POST(request("/api/join", { method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded" } }));
    absorbCookies(res);
    const c = b.jar.get("lb-request");
    if (!c) throw new Error(`no request cookie for ${p}: ${res.headers.get("location")}`);
    return c.split(".")[1];
  });
}

/** The join link invite.mjs printed for a request, opened in browser `b`. */
export async function openJoinLink(b: Browser, linkLine: string): Promise<void> {
  const t = /\/api\/join\/link\?t=([A-Za-z0-9_-]+)/.exec(linkLine)?.[1];
  if (!t) throw new Error("no join link");
  await inBrowser(b, async () => {
    const { GET } = await import("@/app/api/join/link/route");
    absorbCookies(await GET(request(`/api/join/link?t=${t}`)));
  });
}

// ── The databases ──────────────────────────────────────────────────────────────────────────────
export const appRaw = (): Client => createClient({ url: process.env.APP_DATABASE_URL as string, intMode: "number" });
export async function appQuery(sql: string, args: (string | number | null)[] = []) {
  const c = appRaw();
  try {
    return (await c.execute({ sql, args })).rows;
  } finally {
    c.close();
  }
}
export async function dbQuery(dbName: string, sql: string, args: (string | number | null)[] = []) {
  const c = createClient({ url: dbName === "lazyboy" ? (process.env.TURSO_DATABASE_URL as string) : fileOfDb(dbName), intMode: "number" });
  try {
    return (await c.execute({ sql, args })).rows;
  } finally {
    c.close();
  }
}
/** Every row of every table of one database, as text. */
export async function dumpText(dbName: string): Promise<string> {
  const tables = await dbQuery(dbName, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
  const out: string[] = [];
  for (const t of tables) for (const r of await dbQuery(dbName, `SELECT * FROM ${String(t.name)}`)) out.push(`${String(t.name)} ${JSON.stringify(r)}`);
  return out.join("\n");
}

/** Rem's row and database as Phase 2 leaves them: the admin row bound to his account, `lazyboy`
 *  provisioned for him by its first open, and the daily chores' stamp fresh. */
export async function seedRem(): Promise<void> {
  const app = await import("@/lib/app-db");
  await app.readTokenRow(REM_UID); // the production open creates the app schema
  await appQuery(
    `INSERT INTO users (uid, account_id, spotify_id, db_name, status, status_at, is_admin, session_epoch, invited_at)
     VALUES (?, 'rem-account', 'rem-spotify', 'lazyboy', 'active', 0, 1, 0, 0)`,
    [REM_UID],
  );
  const { forUserAt } = await import("@/lib/db");
  const { mintUid } = await import("@/lib/identity");
  await forUserAt(mintUid(REM_UID), "lazyboy").getLastSync();
  await appQuery("INSERT INTO app_meta (key, value) VALUES ('daily_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [String(Date.now())]);
  await appQuery("INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING", [`token_copy:${REM_UID}`, `copied:${Date.now()}`]);
}

/** What invite.mjs --approve does, for a fifth friend past its five-place refusal (a grandfathered
 *  dashboard list, PLAN §12.1's `--force`, which invite.mjs does not have): the same statements. */
export async function provisionPastCap(rid: string): Promise<string> {
  const { USER_SCHEMA_STATEMENTS, userMetaStatement } = await import("@/lib/user-schema");
  const { randomBytes } = await import("node:crypto");
  const B32 = "abcdefghijklmnopqrstuvwxyz234567";
  let uid = "";
  for (const b of randomBytes(12)) uid += B32[b & 31];
  const now = Date.now();
  await appQuery("UPDATE requests SET uid = ? WHERE id = ? AND status = 'pending'", [uid, rid]);
  await appQuery(
    `INSERT INTO users (uid, account_id, spotify_id, db_name, status, status_at, is_admin, session_epoch, invited_at)
     VALUES (?, NULL, ?, ?, 'invited', ?, 0, 0, ?)`,
    [uid, `invite:${rid}`, `lb-u-${uid}`, now, now],
  );
  turso.dbs.set(`lb-u-${uid}`, { Hostname: `lb-u-${uid}-remtbkv.example`, group: "default" });
  const c = createClient({ url: fileOfDb(`lb-u-${uid}`), intMode: "number" });
  for (const s of USER_SCHEMA_STATEMENTS) await c.execute(s);
  await c.execute(userMetaStatement(uid, randomBytes(16).toString("hex")));
  c.close();
  await appQuery("UPDATE requests SET status = 'approved', status_at = ? WHERE id = ?", [now, rid]);
  return uid;
}

export type World = { browsers: Record<Person, Browser>; uid: Record<Person, string>; rid: Partial<Record<Person, string>> };

/** All six enrolled the production way: Rem signs in; each friend files /join, Rem approves with
 *  invite.mjs (F5 past the cap with provisionPastCap), and each signs in with the request cookie. */
export async function enrollAll(): Promise<World> {
  // Lane 71728: loosened, as tests/isolation/invite-user-scripts.test.ts does (converge/final typechecks tests).
  const invite = (await import("../scripts/invite.mjs")).main as (...args: unknown[]) => Promise<number>;
  await seedRem();
  const browsers = Object.fromEntries(PEOPLE.map((p) => [p, new Browser(p)])) as Record<Person, Browser>;
  const uid = { REM: REM_UID } as Record<Person, string>;
  const rid: Partial<Record<Person, string>> = {};
  const loc = await signIn(browsers.REM, "REM");
  if (/error=/.test(loc)) throw new Error(`Rem's sign-in refused: ${loc}`);
  // All five ask first. F5 goes through provisionPastCap as before SEATS 6 (land 71758), when
  // invite.mjs refused a fifth friend; it provisions the same row and database invite.mjs would.
  for (const p of FRIENDS) rid[p] = await fileJoinRequest(browsers[p], p);
  for (const p of FRIENDS) {
    if (p === "F5") await provisionPastCap(rid[p]!);
    else if ((await invite(["--approve", rid[p]], inviteDeps())) !== 0) throw new Error(`approve ${p} failed`);
    const l = await signIn(browsers[p], p);
    if (/error=/.test(l)) throw new Error(`${p}'s sign-in refused: ${l}`);
    uid[p] = String((await appQuery("SELECT uid FROM users WHERE account_id = ?", [accountOf(p)]))[0].uid);
  }
  return { browsers, uid, rid };
}

// ── Serializing what a page or route handed back (the authz harness's rule) ──────────────────────
export async function serialize(node: unknown, depth = 0): Promise<string> {
  if (depth > 40 || node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return (await Promise.all(node.map((n) => serialize(n, depth + 1)))).join(" ");
  if (node instanceof Promise) return serialize(await node, depth + 1);
  if (typeof node !== "object") return "";
  const el = node as { $$typeof?: symbol; type?: unknown; props?: Record<string, unknown> };
  if (el.$$typeof && el.props) {
    const t = el.type as ((p: unknown) => unknown) | undefined;
    if (typeof t === "function" && t.constructor?.name === "AsyncFunction") return serialize(await t(el.props), depth + 1);
    const parts: string[] = [];
    for (const v of Object.values(el.props)) {
      if (typeof v === "function") continue;
      parts.push(await serialize(v, depth + 1));
      if (typeof v === "object" && v && !(v as { $$typeof?: unknown }).$$typeof && !Array.isArray(v)) parts.push(safeJson(v));
    }
    return parts.join(" ");
  }
  return safeJson(node);
}
function safeJson(v: unknown): string {
  const seen = new WeakSet();
  try {
    return JSON.stringify(v, (_k, x) => {
      if (typeof x === "function" || typeof x === "symbol") return undefined;
      if (x && typeof x === "object") {
        if (seen.has(x)) return undefined;
        seen.add(x);
      }
      return x;
    });
  } catch {
    return "";
  }
}

export type Outcome = { kind: "response"; status: number; text: string; headers: Headers } | { kind: "redirect"; to: string } | { kind: "notFound" } | { kind: "value"; text: string } | { kind: "throw"; message: string };

/** Run an entry point in browser `b` and say what it did. */
export async function run(b: Browser, fn: () => Promise<unknown>): Promise<Outcome> {
  return inBrowser(b, async () => {
    try {
      const v = await fn();
      if (v instanceof Response) return { kind: "response", status: v.status, text: await v.text(), headers: v.headers };
      return { kind: "value", text: await serialize(v) };
    } catch (e) {
      const d = (e as { digest?: unknown })?.digest;
      if (typeof d === "string" && d.startsWith("NEXT_REDIRECT")) return { kind: "redirect", to: d.split(";")[2] ?? "" };
      if (typeof d === "string" && d.startsWith("NEXT_HTTP_ERROR_FALLBACK;404")) return { kind: "notFound" };
      return { kind: "throw", message: e instanceof Error ? e.message : String(e) };
    } finally {
      await flushAfter();
    }
  });
}

export const outcomeText = (o: Outcome) =>
  o.kind === "response" ? `${o.status} ${o.headers.get("etag") ?? ""} ${o.text}` : o.kind === "value" ? o.text : o.kind === "redirect" ? `redirect ${o.to}` : o.kind === "throw" ? `throw ${o.message}` : "notFound";

/** Write a JSON result under the lane's out/ directory when LB71762_OUT names it. */
export function saveOut(name: string, value: unknown): void {
  const dir = process.env.LB71762_OUT;
  if (!dir) return;
  writeFileSync(path.join(dir, name), JSON.stringify(value, null, 2));
}
