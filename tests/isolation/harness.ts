// Shared pieces of the isolation suite (PLAN.md §6.4 "What the harness gains"): a two-user
// token store in memory, a scripted Spotify that answers per bearer and logs which bearer each
// call carried, and the check functions the planted-bug self-test runs against broken
// implementations (tests/isolation/planted-bugs.test.ts).
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient, type Client } from "@libsql/client";
import { expect, vi } from "vitest";
import type { SpotifyTokens } from "@/lib/db";
import { mintUid, type IdentityVerdict, type SessionClaims, type Uid } from "@/lib/identity";
import { createTokenCore, type TokenStore } from "@/lib/token-core";
import { parseTokenKeys, type TokenKey } from "@/lib/token-crypto";

export const A: Uid = mintUid("aaaaaaaaaaaa");
export const B: Uid = mintUid("bbbbbbbbbbbb");

export const EXPIRED = 1_000; // epoch seconds, long past
export const FAR = 4_000_000_000;

/** One row per uid plus a lease per uid, as `user_tokens` and `lock:spotify_refresh:<uid>` will
 *  be in Phase 2. `writes` records every set/clear by uid. */
export function memoryTokenStore(initial: Record<string, SpotifyTokens>) {
  const rows = new Map<string, SpotifyTokens>(Object.entries(initial));
  // Each row's version (Phase 2: its blob): a refresh writes and a clear deletes only over the
  // version it read.
  const revs = new Map<string, number>([...rows.keys()].map((k) => [k, 0]));
  let rev = 0;
  const locks = new Map<string, { owner: string; until: number }>();
  const writes: { op: "set" | "update" | "clear"; uid: string }[] = [];
  const put = (uid: string, t: SpotifyTokens) => {
    rows.set(uid, { accessToken: t.accessToken, refreshToken: t.refreshToken, expiresAt: t.expiresAt });
    revs.set(uid, ++rev);
  };
  const store: TokenStore = {
    async get(uid) {
      const t = rows.get(uid);
      return t ? { ...t, rev: String(revs.get(uid)) } : null;
    },
    async set(uid, t) {
      writes.push({ op: "set", uid });
      put(uid, t);
    },
    async update(uid, t, read) {
      if (String(revs.get(uid)) !== read.rev || !rows.has(uid)) return false;
      writes.push({ op: "update", uid });
      put(uid, t);
      return true;
    },
    async clear(uid, read) {
      if (String(revs.get(uid)) !== read.rev) return;
      writes.push({ op: "clear", uid });
      rows.delete(uid);
      revs.delete(uid);
    },
    async remove(uid) {
      writes.push({ op: "clear", uid });
      rows.delete(uid);
      revs.delete(uid);
    },
    async lock(uid, ttlMs) {
      const l = locks.get(uid);
      if (l && l.until > Date.now()) return null;
      const owner = Math.random().toString(36).slice(2);
      locks.set(uid, { owner, until: Date.now() + ttlMs });
      return owner;
    },
    async unlock(uid, owner) {
      if (locks.get(uid)?.owner === owner) locks.delete(uid);
    },
  };
  return { store, rows, locks, writes };
}

export type SpotifyCall = { url: string; bearer: string | null; refreshToken: string | null };

/** A scripted Spotify: the token endpoint answers `at:<refresh token>` (or invalid_grant for a
 *  refresh token in `dead`; with `rotate`, also a new refresh token `<old>+`), after `delayMs`,
 *  and every call is logged with the bearer it carried. Install with
 *  `vi.stubGlobal("fetch", spotify.fetch)`. */
export function scriptedSpotify(opts: { dead?: string[]; delayMs?: number; rotate?: boolean } = {}) {
  const calls: SpotifyCall[] = [];
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    const auth = headers.get("authorization");
    const bearer = auth?.startsWith("Bearer ") ? auth.slice(7) : null;
    let refreshToken: string | null = null;
    if (init?.body instanceof URLSearchParams) refreshToken = init.body.get("refresh_token");
    calls.push({ url, bearer, refreshToken });
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    if (url.startsWith("https://accounts.spotify.com/api/token")) {
      if (refreshToken && opts.dead?.includes(refreshToken)) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return Response.json({
        access_token: `at:${refreshToken}`,
        expires_in: 3600,
        ...(opts.rotate ? { refresh_token: `${refreshToken}+` } : {}),
      });
    }
    // A data call answers with the bearer's owner, so a test can see whose account it reached.
    return Response.json({ bearer });
  };
  return { calls, fetch: vi.fn(fetchImpl) };
}

/** Point app-db.ts at a fresh app database file (PLAN.md §6.4: the harness's `app.db`), created
 *  at first use by the production open path, and hand back a raw client on the same file for
 *  seeding and for reading what the code wrote. */
export function freshAppDb(): { url: string; raw: () => Client; close: () => void } {
  const dir = mkdtempSync(path.join(tmpdir(), "lazyboy-app-"));
  const url = `file:${path.join(dir, "app.db")}`;
  process.env.APP_DATABASE_URL = url;
  let c: Client | null = null;
  return {
    url,
    raw: () => (c ??= createClient({ url, intMode: "number" })),
    close: () => c?.close(),
  };
}

/** A users row, seeded raw (provisioning itself is Phase 4a's invite script). */
export async function seedUser(
  raw: Client,
  u: { uid: string; status: string; admin?: boolean; epoch?: number; accountId?: string | null; spotifyId?: string; statusAt?: number },
): Promise<void> {
  await raw.execute({
    sql: `INSERT INTO users (uid, account_id, spotify_id, db_name, status, status_at, is_admin, session_epoch, invited_at)
          VALUES (:uid, :aid, :sid, :db, :status, :at, :admin, :ep, 0)`,
    args: {
      uid: u.uid,
      aid: u.accountId === undefined ? `acct-${u.uid}` : u.accountId,
      sid: u.spotifyId ?? `sp-${u.uid}`,
      db: u.admin ? "lazyboy" : `lb-u-${u.uid}`,
      status: u.status,
      at: u.statusAt ?? 0,
      admin: u.admin ? 1 : 0,
      ep: u.epoch ?? 0,
    },
  });
}

/** What `invite.mjs --approve` leaves (Phase 4a): an `invited` users row with no account_id and a
 *  placeholder Spotify id, and its request `approved` and linked to it. Seeded raw, for tests of
 *  the claim; the script's own path is tested in tests/invite-script.test.ts. */
export async function seedApprovedInvite(raw: Client, o: { rid: string; uid: string; invitedAt: number }): Promise<void> {
  await raw.batch(
    [
      {
        sql: `INSERT INTO users (uid, account_id, spotify_id, db_name, status, status_at, is_admin, session_epoch, invited_at)
              VALUES (:uid, NULL, :sid, :db, 'invited', :at, 0, 0, :at)`,
        args: { uid: o.uid, sid: `invite:${o.rid}`, db: `lb-u-${o.uid}`, at: o.invitedAt },
      },
      { sql: "UPDATE requests SET status = 'approved', status_at = :at, uid = :uid WHERE id = :rid", args: { at: o.invitedAt, uid: o.uid, rid: o.rid } },
    ],
    "write",
  );
}

type Pair = { accessToken: string; refreshToken: string };
export type Cipher = {
  encrypt: (keys: TokenKey[], uid: string, t: Pair) => string;
  decrypt: (keys: TokenKey[], uid: string, blob: string) => Pair;
};
const testKeys = () => parseTokenKeys(`v1:${randomBytes(32).toString("base64")}`);

/** The associated data's contract (PLAN.md §5.3): A's ciphertext copied into B's row does not
 *  decrypt as B, so write access to the app database without the key cannot graft one user's
 *  grant onto another's account. */
export function expectCiphertextBoundToUser(c: Cipher): void {
  const keys = testKeys();
  const blob = c.encrypt(keys, A, { accessToken: "at-A", refreshToken: "rt-A" });
  expect(c.decrypt(keys, A, blob)).toEqual({ accessToken: "at-A", refreshToken: "rt-A" });
  expect(() => c.decrypt(keys, B, blob)).toThrow();
}

/** GCM's contract: never two writes under one key with the same IV. */
export function expectFreshIvPerWrite(encrypt: Cipher["encrypt"]): void {
  const keys = testKeys();
  const ivs = new Set<string>();
  for (let i = 0; i < 64; i++) {
    const blob = encrypt(keys, A, { accessToken: "at-A", refreshToken: "rt-A" });
    ivs.add(Buffer.from(blob.slice(blob.indexOf(".") + 1), "base64url").subarray(0, 12).toString("hex"));
  }
  expect(ivs.size).toBe(64);
}

export async function until(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > timeoutMs) throw new Error("until: timed out");
    await new Promise((r) => setTimeout(r, 2));
  }
}

/** Security R4 (PLAN.md §5.2): a refresh that read the old grant before a sign-in cannot
 *  overwrite the new one. A's token is expired; while its refresh is at Spotify, A signs in
 *  again; afterwards the row holds the sign-in's grant and the refresh answers with it. Needs a
 *  scripted Spotify with a delay, and A live in `store`. */
export async function expectRefreshLosesToSignIn(
  store: TokenStore,
  spotify: ReturnType<typeof scriptedSpotify>,
): Promise<void> {
  const core = createTokenCore(store);
  await store.set(A, { accessToken: "old-A", refreshToken: "rt-A", expiresAt: EXPIRED });
  const refreshing = core.getValidAccessToken(A);
  await until(() => spotify.calls.some((c) => c.url.includes("/api/token")));
  await store.set(A, { accessToken: "signin-A", refreshToken: "rt-A2", expiresAt: FAR });
  expect((await refreshing)?.accessToken).toBe("signin-A");
  expect(await store.get(A)).toMatchObject({ accessToken: "signin-A", refreshToken: "rt-A2", expiresAt: FAR });
}

/** A store answers each uid with that uid's own row, and nothing once that row is gone. */
export async function expectStoreAnswersOwnRow(store: TokenStore): Promise<void> {
  await store.set(A, { accessToken: "at-A", refreshToken: "rt-A", expiresAt: FAR });
  await store.set(B, { accessToken: "at-B", refreshToken: "rt-B", expiresAt: FAR });
  expect((await store.get(A))?.accessToken).toBe("at-A");
  expect((await store.get(B))?.accessToken).toBe("at-B");
  await store.clear(A, (await store.get(A))!);
  expect(await store.get(A)).toBeNull();
  expect((await store.get(B))?.accessToken).toBe("at-B");
}

/** SIGNUPS=owner, the one-variable freeze (PLAN.md §12.1): unset or `owner`, the identity read
 *  refuses a friend's otherwise live cookie whatever the row says and still admits the admin;
 *  `invite` admits the friend (the positive control). Needs both rows live in the app database. */
export async function expectSignupsOwnerRefusesFriend(
  read: (claims: SessionClaims) => Promise<IdentityVerdict>,
  c: { admin: SessionClaims; friend: SessionClaims },
): Promise<void> {
  for (const mode of ["", "owner"]) {
    vi.stubEnv("SIGNUPS", mode);
    expect(await read(c.friend)).toEqual({ kind: "refused", reason: "signups" });
    expect((await read(c.admin)).kind).toBe("allowed");
  }
  vi.stubEnv("SIGNUPS", "invite");
  expect((await read(c.friend)).kind).toBe("allowed");
}

/** One sentinel per configured key (PLAN.md §5.3): a wrong key refuses to serve wherever it sits
 *  in TOKEN_KEYS, not only first. After a rotation the older key is second and every blob not yet
 *  re-encrypted needs it. Needs `TOKEN_KEYS` = one good `v1` key whose sentinel `ready` wrote. */
export async function expectWrongOlderKeyRefuses(ready: () => Promise<TokenKey[]>): Promise<void> {
  const good = process.env.TOKEN_KEYS!;
  const v2 = `v2:${randomBytes(32).toString("base64")}`;
  vi.stubEnv("TOKEN_KEYS", `${v2},v1:${randomBytes(32).toString("base64")}`);
  await expect(ready()).rejects.toThrow(/key v1 does not open its sentinel/);
  vi.stubEnv("TOKEN_KEYS", `${v2},${good}`);
  expect((await ready()).map((k) => k.id)).toEqual(["v2", "v1"]);
}

/** The core's contract that a shared in-flight promise breaks (01e A2, PLAN.md §5.2): two users
 *  whose tokens are both expired, refreshed at the same moment in one process, each end with
 *  their own token, after one token-endpoint call each. */
export async function expectConcurrentRefreshIsolated(
  getValid: (uid: Uid) => Promise<{ uid: string; accessToken: string } | null>,
  spotify: ReturnType<typeof scriptedSpotify>,
): Promise<void> {
  const [a, b] = await Promise.all([getValid(A), getValid(B)]);
  expect(a?.uid).toBe(A);
  expect(a?.accessToken).toBe("at:rt-A");
  expect(b?.uid).toBe(B);
  expect(b?.accessToken).toBe("at:rt-B");
  const tokenCalls = spotify.calls.filter((c) => c.url.includes("/api/token"));
  expect(tokenCalls.map((c) => c.refreshToken).sort()).toEqual(["rt-A", "rt-B"]);
}

// ── Phase 4a's checks, which the planted-bug self-test also runs against broken versions ──────

type ClaimFn = (rid: string, accountId: string, spotifyId: string, now: number) => Promise<{ uid: string } | null>;

/** The claim (PLAN.md §5.1, T9): an approved invite binds the first account that claims it, once;
 *  a second account, a bound invite whose request still reads approved, and a pending request
 *  claim nothing. Needs a fresh app database; seeds its own rows. */
export async function expectInviteClaimedOnce(raw: Client, claim: ClaimFn): Promise<void> {
  const now = Date.now();
  const req = (id: string, email: string) =>
    raw.execute({
      sql: "INSERT INTO requests (id, email, name, status, created_at, status_at, terms_version) VALUES (?, ?, 'n', 'pending', ?, ?, 'v')",
      args: [id, email, now, now],
    });
  await req("rrrrrrrrrrr1", "x@example.com");
  await seedApprovedInvite(raw, { rid: "rrrrrrrrrrr1", uid: "xxxxxxxxxxxx", invitedAt: now - 1000 });
  expect((await claim("rrrrrrrrrrr1", "acct-x", "sp-x", now))?.uid).toBe("xxxxxxxxxxxx");
  expect(await claim("rrrrrrrrrrr1", "acct-z", "sp-z", now)).toBeNull();
  await raw.execute("UPDATE requests SET status = 'approved' WHERE id = 'rrrrrrrrrrr1'");
  expect(await claim("rrrrrrrrrrr1", "acct-z", "sp-z", now)).toBeNull();
  await req("rrrrrrrrrrr2", "y@example.com");
  expect(await claim("rrrrrrrrrrr2", "acct-y", "sp-y", now)).toBeNull();
  const [x] = (await raw.execute("SELECT account_id FROM users WHERE uid = 'xxxxxxxxxxxx'")).rows;
  expect(x.account_id).toBe("acct-x");
}

/** Log out (RULINGS Oct 15 1:33 PM): the epoch moves and the token row goes, for that uid only. */
export async function expectLogOutStopsCapture(raw: Client, logOut: (uid: Uid) => Promise<void>): Promise<void> {
  for (const u of [A, B]) {
    await raw.execute({ sql: "INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (?, 'v1.x', 0, 0)", args: [u] });
  }
  await logOut(A);
  const rows = (await raw.execute("SELECT u.uid, u.session_epoch, count(t.uid) AS tokens FROM users u LEFT JOIN user_tokens t ON t.uid = u.uid WHERE u.uid IN (?, ?) GROUP BY u.uid ORDER BY u.uid", [A, B])).rows;
  expect(rows.map((r) => [r.uid, r.session_epoch, r.tokens])).toEqual([
    [A, 1, 0],
    [B, 0, 1],
  ]);
}

/** The deletion job's first refusal (PLAN.md §12.3, decision 21 as ruled): never the admin. */
export async function expectDeletionRefusesAdmin(raw: Client, run: (uid: string) => Promise<{ kind: string }>): Promise<void> {
  const o = await run(A);
  expect(o.kind).toBe("refused");
  const [a] = (await raw.execute({ sql: "SELECT status, session_epoch FROM users WHERE uid = ?", args: [A] })).rows;
  expect(a).toEqual({ status: "active", session_epoch: 0 });
}

// The names the deletion job takes (PLAN.md §12.3, §12.5): a uid's `lb-u-<uid>` and a restore's
// `lb-u-<uid>-r<N>`, N of one to three digits, the uid twelve of a-z and 2-7.
export const USERS_DB_NAMES = [`lb-u-${B}`, `lb-u-${B}-r1`, `lb-u-${B}-r42`, `lb-u-${B}-r999`];
/** Names no destroy takes: every other shape, a uid outside the alphabet (0, 1, 8, 9) included. */
export const NOT_USERS_DB_NAMES = [
  "lazyboy",
  "lazyboy-app",
  "lazy-boy",
  "lazyboy-r1",
  `lb-u-${B}-r1000`,
  `lb-u-${B}-r`,
  `lb-u-${B}-rx`,
  `lb-u-${B}-r1-old`,
  `lb-u-${B}-r1\n`,
  `lb-u-${B}x`,
  "lb-u-bbbbbbbbbbb",
  "lb-u-BBBBBBBBBBBB",
  `x-lb-u-${B}`,
  `x-lb-u-${B}-r1`,
  "lb-u-bbbbbbbbbbb1",
  "lb-u-0bbbbbbbbbbb",
  "lb-u-bbbbbbbbbb89-r1",
];

/** Both Platform API clients' destroy (turso-platform.ts, scripts/turso-mac.mjs): every name but a
 *  uid's database refused before any call to Turso. The global fetch is stubbed here and records. */
export async function expectDestroyRefusesOtherNames(destroy: (name: string) => Promise<void>): Promise<void> {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${String(url)}`);
    return Response.json({});
  });
  for (const name of NOT_USERS_DB_NAMES) await expect(destroy(name), JSON.stringify(name)).rejects.toThrow(/only a friend's/);
  expect(calls).toEqual([]);
}

/** Both clients' list of the organization's databases: any answer but a 200 with a `databases` array
 *  whose every entry carries its `Name` as a string throws, never an empty or partial list, so the
 *  deletion job waits rather than miss one of the uid's databases (a user marked `deleted` is never
 *  looked at again). An entry without one named no database, and the job passed over the stripped
 *  original (lane 0522). */
export async function expectListFailsLoudly(list: () => Promise<string[]>): Promise<void> {
  const answers: [number, unknown][] = [
    [500, { error: "internal" }],
    [503, { databases: [{ Name: `lb-u-${B}` }] }],
    [401, { databases: [] }],
    [502, "bad gateway"],
    [200, { error: "no list" }],
    [200, { databases: null }],
    [200, { databases: [{ name: "lazyboy" }, { name: `lb-u-${B}` }] }],
    [200, { databases: [{ Name: "lazyboy" }, { group: "default" }] }],
    [200, { databases: [{ Name: "lazyboy" }, { Name: 7 }] }],
    [200, { databases: [{ Name: "lazyboy" }, null] }],
  ];
  for (const [status, body] of answers) {
    vi.stubGlobal("fetch", async () => (typeof body === "string" ? new Response(body, { status }) : Response.json(body, { status })));
    await expect(list(), `${status} ${JSON.stringify(body)}`).rejects.toThrow();
  }
  vi.stubGlobal("fetch", async () => Response.json({ databases: [{ Name: "lazyboy" }, { Name: `lb-u-${B}-r1` }] }));
  expect(await list()).toEqual(["lazyboy", `lb-u-${B}-r1`]);
}

/** Both runners' owner read, at its look up of the database (GET database): only a 404 is "no such
 *  database", which the deletion job passes over; any other answer that is not a 200 carrying the
 *  database throws, whatever its body and for a restore's name as for the original's, so the job
 *  waits rather than finish and leave that database (lanes 0516, 0522). A body is JSON, sent as text
 *  (a gateway's page), or none (null). */
export async function expectOwnerOfFailsLoudly(ownerOf: (name: string) => Promise<string | null>): Promise<void> {
  const names = [`lb-u-${B}`, `lb-u-${B}-r1`];
  const answers = (name: string): [number, unknown, "throws" | "null"][] => [
    [500, { error: "internal" }, "throws"],
    [503, { error: "unavailable" }, "throws"],
    [503, "<html><body><h1>503 Service Temporarily Unavailable</h1></body></html>", "throws"],
    [502, "bad gateway", "throws"],
    [401, { error: "unauthorized" }, "throws"],
    [403, { error: "forbidden" }, "throws"],
    [403, null, "throws"],
    [429, { error: "rate limited" }, "throws"],
    [429, null, "throws"],
    [400, { error: "bad request" }, "throws"],
    [409, { error: "conflict" }, "throws"],
    [200, "<html>gateway</html>", "throws"],
    [200, {}, "throws"],
    [200, { database: { Name: name } }, "throws"],
    [404, { error: "not found" }, "null"],
  ];
  const calls: string[] = [];
  const got: Record<string, string> = {};
  const want: Record<string, string> = {};
  for (const name of names) {
    for (const [status, body, outcome] of answers(name)) {
      vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
        calls.push(`${init?.method ?? "GET"} ${String(url).replace(/^.*\/databases\//, "")}`);
        return body === null || typeof body === "string" ? new Response(body, { status }) : Response.json(body, { status });
      });
      const row = `${name} ${status} ${JSON.stringify(body)}`;
      want[row] = outcome;
      got[row] = await ownerOf(name).then(
        (owner) => (owner === null ? "null" : `reads ${JSON.stringify(owner)}`),
        () => "throws",
      );
    }
  }
  expect(got).toEqual(want);
  expect(calls).toEqual(names.flatMap((name) => answers(name).map(() => `GET ${name}`)));
}

/** Both runners' destroy, at Turso's answer to the DELETE: a 200, or a 404 for a database already
 *  gone, resolves; any other answer throws, whatever its body and for a restore's name as for the
 *  original's, so the deletion job waits rather than finish with the database left, which nothing
 *  reaches again once the row is `deleted` (lanes 0518, 0520). Another 2xx throws too: Turso
 *  documents a 200, and a 202 is accepted, not done (lane 0522). A body is JSON, sent as text (a
 *  gateway's page), or none (null). */
export async function expectDestroyFailsLoudly(destroy: (name: string) => Promise<void>): Promise<void> {
  const names = [`lb-u-${B}`, `lb-u-${B}-r1`];
  const answers = (name: string): [number, unknown, "throws" | "resolves"][] => [
    [500, { error: "internal" }, "throws"],
    [503, { error: "unavailable" }, "throws"],
    [503, "<html><body><h1>503 Service Temporarily Unavailable</h1></body></html>", "throws"],
    [502, "bad gateway", "throws"],
    [401, { error: "unauthorized" }, "throws"],
    [403, { error: "forbidden" }, "throws"],
    [403, null, "throws"],
    [429, { error: "rate limited" }, "throws"],
    [429, null, "throws"],
    [400, { error: "bad request" }, "throws"],
    [409, { error: "conflict" }, "throws"],
    [201, { database: name }, "throws"],
    [202, { database: name }, "throws"],
    [204, null, "throws"],
    [200, { database: name }, "resolves"],
    [404, { error: "not found" }, "resolves"],
  ];
  const calls: string[] = [];
  const got: Record<string, string> = {};
  const want: Record<string, string> = {};
  for (const name of names) {
    for (const [status, body, outcome] of answers(name)) {
      vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
        calls.push(`${init?.method ?? "GET"} ${String(url).replace(/^.*\/databases\//, "")}`);
        return body === null || typeof body === "string" ? new Response(body, { status }) : Response.json(body, { status });
      });
      const row = `${name} ${status} ${JSON.stringify(body)}`;
      want[row] = outcome;
      got[row] = await destroy(name).then(
        () => "resolves",
        () => "throws",
      );
    }
  }
  expect(got).toEqual(want);
  expect(calls).toEqual(names.flatMap((name) => answers(name).map(() => `DELETE ${name}`)));
}

/** Every look up (GET) and DELETE of a restored uid's two databases, `lb-u-<uid>` and the row's own
 *  `lb-u-<uid>-r1` (PLAN.md §12.5), failed a few ways: a gateway's page or text, a 429, a 403 with no
 *  body, and for a look up a 200 page. The entry points' tables run every one, in the runtime
 *  (deletion-entry-points) and on the Mac (invite-user-scripts), so a catch keyed on a restore's name
 *  or on the answer is seen there (lane 0522). `kept` is what a run stopped there leaves: both for a
 *  look up, which comes before any destroy, and for the row's own -r1, destroyed first; the original
 *  alone for its own DELETE. */
export function failingLookUpsAndDeletes(uid: string): { call: string; what: string; answer: () => Response; kept: string[] }[] {
  const [orig, copy] = [`lb-u-${uid}`, `lb-u-${uid}-r1`];
  const answers: [string, () => Response][] = [
    ["a 503 page", () => new Response("<html><body><h1>503 Service Temporarily Unavailable</h1></body></html>", { status: 503 })],
    ["a 502 text", () => new Response("bad gateway", { status: 502 })],
    ["a 429", () => Response.json({ error: "rate limited" }, { status: 429 })],
    ["a 403 with no body", () => new Response(null, { status: 403 })],
  ];
  const page200: [string, () => Response] = ["a 200 page", () => new Response("<html><body>gateway</body></html>", { status: 200 })];
  return [orig, copy].flatMap((name) => [
    ...[...answers, page200].map(([what, answer]) => ({ call: `GET ${name}`, what, answer, kept: [orig, copy] })),
    ...answers.map(([what, answer]) => ({ call: `DELETE ${name}`, what, answer, kept: name === copy ? [orig, copy] : [orig] })),
  ]);
}

/** Lists Turso answers with a 200 that name none of a uid's databases (lane 0522's G4): entries keyed
 *  `name`, entries without a name, an empty array, and a list cut to the other databases. `names` is
 *  what Turso holds, read when the list is asked for. The deletion job waits on each: the clients
 *  throw on the first two, and the job on a list that leaves out the row's own database (or, since
 *  lane 0524, the original `lb-u-<uid>`) while Turso has it. */
export function listsWithoutTheUid(names: () => string[], uid: string): [string, () => Response][] {
  return [
    ["entries keyed `name`", () => Response.json({ databases: names().map((name) => ({ name, group: "default" })) })],
    ["entries without a name", () => Response.json({ databases: names().map(() => ({ group: "default" })) })],
    ["an empty array", () => Response.json({ databases: [] })],
    ["the other databases only", () => Response.json({ databases: names().filter((n) => !n.includes(uid)).map((Name) => ({ Name, group: "default" })) })],
  ];
}

/** Lists Turso answers after a stopped run of a restored uid's deletion or withdrawal destroyed the
 *  row's own `lb-u-<uid>-r1` and left its original (lane 0524): the list fails (a 503 page, a 429,
 *  entries without a name), or answers a 200 without the original (an empty array, the other
 *  databases only, the gone `-r1` alone). `fails` marks the first three. The job waits on each while
 *  Turso has the original, which it looks up by name whatever the list says. `names` is what Turso
 *  holds, read when the list is asked for; more than one uid builds the lists for each at once. */
export function listsAfterAStoppedRun(names: () => string[], ...uids: string[]): { what: string; answer: () => Response; fails: boolean }[] {
  const theUids = (n: string) => uids.some((uid) => n.includes(uid));
  return [
    { what: "a 503 page", answer: () => new Response("<html><body><h1>503 Service Temporarily Unavailable</h1></body></html>", { status: 503 }), fails: true },
    { what: "a 429", answer: () => Response.json({ error: "rate limited" }, { status: 429 }), fails: true },
    { what: "entries without a name", answer: () => Response.json({ databases: names().map(() => ({ group: "default" })) }), fails: true },
    { what: "an empty array", answer: () => Response.json({ databases: [] }), fails: false },
    {
      what: "the other databases only",
      answer: () => Response.json({ databases: names().filter((n) => !theUids(n)).map((Name) => ({ Name, group: "default" })) }),
      fails: false,
    },
    { what: "the gone -r1 alone", answer: () => Response.json({ databases: uids.map((uid) => ({ Name: `lb-u-${uid}-r1`, group: "default" })) }), fails: false },
  ];
}

/** Lists Turso answers with a 200 after a run failed on the DELETE of a copy only the list finds
 *  (lane 0528): a uid restored twice (the first restore's stripped `-r1`) or a §12.5 restore in
 *  flight (its copy made, `db_name` not yet moved). Step 2 destroys such copies before the row's own
 *  database and the original, so that run left every database of the uid's, and each list leaves out
 *  one of the two the job looks up by name: an empty array, the other databases only, the row's own
 *  database alone (`rows`: each uid's `db_name`). The job waits on each. `names` is what Turso holds,
 *  read when the list is asked for; more than one uid builds the lists for each at once. */
export function listsAfterACopysDeleteFailed(names: () => string[], rows: Record<string, string>): { what: string; answer: () => Response }[] {
  const theUids = (n: string) => Object.keys(rows).some((uid) => n.includes(uid));
  return [
    { what: "an empty array", answer: () => Response.json({ databases: [] }) },
    { what: "the other databases only", answer: () => Response.json({ databases: names().filter((n) => !theUids(n)).map((Name) => ({ Name, group: "default" })) }) },
    { what: "the row's own database alone", answer: () => Response.json({ databases: Object.values(rows).map((Name) => ({ Name, group: "default" })) }) },
  ];
}

/** Row names no deletion of B's takes (`users.db_name` is UNIQUE, so not the admin's `lazyboy`). */
export const NOT_B_ROW_NAMES = [
  ...NOT_USERS_DB_NAMES.filter((n) => n !== "lazyboy"),
  "lazyboy-copy",
  "lb-u-dddddddddddd",
  "lb-u-cccccccccccc-r1",
  `lb-u-${B}-r1x`,
];

/** The deletion job's name refusal (PLAN.md §12.3): B's row naming anything but `lb-u-B` or a
 *  restore's `lb-u-B-r<N>` is refused, and so is a uid outside the alphabet naming its own
 *  `lb-u-<uid>`, each before anything changes. B is seeded `active` at epoch 0; its name is put back. */
export async function expectDeletionRefusesOtherNames(raw: Client, run: (uid: string) => Promise<{ kind: string; reason?: string }>): Promise<void> {
  const refused = async (uid: string, name: string) => {
    expect(await run(uid), JSON.stringify(name)).toEqual({ kind: "refused", reason: "name" });
    const [u] = (await raw.execute({ sql: "SELECT status, session_epoch FROM users WHERE uid = ?", args: [uid] })).rows;
    expect(u, JSON.stringify(name)).toEqual({ status: "active", session_epoch: 0 });
  };
  for (const name of NOT_B_ROW_NAMES) {
    await raw.execute({ sql: "UPDATE users SET db_name = ? WHERE uid = ?", args: [name, B] });
    await refused(B, name);
  }
  await raw.execute({ sql: "UPDATE users SET db_name = ? WHERE uid = ?", args: [`lb-u-${B}`, B] });
  const odd = "bbbbbbbbbbb1";
  await seedUser(raw, { uid: odd, status: "active" });
  await refused(odd, `lb-u-${odd}`);
  await raw.execute({ sql: "DELETE FROM users WHERE uid = ?", args: [odd] });
}

/** /usage, the admin's page (PLAN.md §6.2 layer 7): a friend's telemetry counts in the per-page
 *  numbers, but none of their opens or error messages is listed; the admin's are. `admin` is the
 *  admin's uid, `friend` another's; `read` is the page's client-timings read for the admin. */
export async function expectFriendTelemetryAggregated(
  admin: string,
  friend: string,
  read: (admin: string) => Promise<{ pages: { page: string; views: number }[]; opens: { page: string }[]; errors: { message: string }[] }>,
): Promise<void> {
  const { recordClientMetrics } = await import("@/lib/db");
  const view = (session: string, page: string, pv: string) => [
    { session, page, event: "pageview", value: null, meta: `pv:${pv}` },
    { session, page, event: "fcp", value: 400, meta: `pv:${pv}` },
  ];
  await recordClientMetrics(view("s-admin", "/home", "a1"), admin);
  await recordClientMetrics(
    [...view("s-friend", "/playlists/[id]", "f1"), { session: "s-friend", page: "/playlists/[id]", event: "js-error", value: null, meta: "pv:f1|FRIEND-only error text" }],
    friend,
  );
  const r = await read(admin);
  expect(r.pages.find((p) => p.page === "/playlists/[id]")?.views).toBe(1);
  expect(r.opens.filter((o) => o.page === "/playlists/[id]")).toEqual([]);
  expect(JSON.stringify(r.errors)).not.toContain("FRIEND-only");
  expect(r.opens.filter((o) => o.page === "/home").length).toBeGreaterThanOrEqual(1);
}

/** /api/now-playing's memo (PLAN.md §6.6): one user's answer is never another's. */
export function expectMemoPerUser(get: (uid: Uid, now: number) => { playing: unknown } | null, set: (uid: Uid, now: number, p: unknown) => void): void {
  set(A, 1_000, "A-only-track");
  expect(get(A, 1_001)).toEqual({ playing: "A-only-track" });
  expect(get(B, 1_001)).toBeNull();
}

/** /join under SIGNUPS=owner sends the app database nothing: no counter is read for a shut door.
 *  The store is a production URL whose every request is counted; the caller's afterEach unstubs. */
export async function expectShutJoinReadsNothing(page: () => Promise<unknown>): Promise<void> {
  let sent = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      sent++;
      return new Response("no", { status: 503 });
    }),
  );
  vi.stubEnv("VERCEL_ENV", "production");
  vi.stubEnv("APP_DATABASE_URL", "https://lazyboy-app-test.example.invalid");
  vi.stubEnv("SIGNUPS", "owner");
  await page();
  expect(sent).toBe(0);
}
