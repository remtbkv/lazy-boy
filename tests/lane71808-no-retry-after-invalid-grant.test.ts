// Lane 71808 (Rem, Dec 19, 2:58 AM: "sure, you can drop it"): after Spotify answers a refresh with
// invalid_grant, nothing sends that refresh token to Spotify again. Spotify's authorization guide
// says "Do not retry the refresh request" after invalid_grant; the tick's confirming refresh 10
// minutes later (and lane 71749's refresh right before the day-4 deletion) resent the same token.
// Now the failure stops the user, decides the verdict at once (decision 21: a friend's young grant
// is revoked, deleted on day 4 unless they sign in first) and discards the stored tokens through
// the compare-before-clear guard, so a token a sign-in stored meanwhile survives. The two
// protections that need no retry still hold: several users failing in one window deletes no one,
// and signing in during the four days cancels the deletion.
//
// Everything runs through the production pieces: the tick (runTick) with the real token core over
// the real app token store and crypto, auth.ts's hook (stopDeadGrant), the daily chores and the
// deletion job; Spotify's token endpoint is scripted.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execDeletionStatements, getAppMeta, stopDeadGrant } from "@/lib/app-db";
import { runPhase4aChores, type DailyDeps } from "@/lib/daily-4a";
import { runDeletion, type DeletionDeps } from "@/lib/deletion";
import { mintUid, type Uid } from "@/lib/identity";
import { resolveSignIn } from "@/lib/identity-read";
import { runTick } from "@/lib/sync/tick";
import { createTokenCore } from "@/lib/token-core";
type TokenCore = ReturnType<typeof createTokenCore>;
import { encryptTokens } from "@/lib/token-crypto";
import { tokenKeysReady } from "@/lib/token-keys";
import { appTokenStore } from "@/lib/token-store-app";
import { freshAppDb, seedUser } from "./isolation/harness";
import { ZEN, memoryStepStore, stubCronSecrets, tickDeps, tickSpotify, type Script } from "./isolation/tick-harness";

const R: Uid = mintUid("rrrrrrrrrrrr"); // the admin
const X: Uid = mintUid("xxxxxxxxxxxx");
const Y: Uid = mintUid("yyyyyyyyyyyy");
const MIN = 60_000;
const DAY = 86_400_000;
// The token core stamps the failure with the wall clock (auth.ts's hook), so the tests' clock is it.
const NOW = Date.now();
const NOW_S = Math.floor(NOW / 1000);

let db: ReturnType<typeof freshAppDb>;
let tokenCalls: string[];
let refuse: Set<string>;
let duringRefresh: ((refreshToken: string) => Promise<void>) | null;
let destroyed: string[];
let core: TokenCore;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
const statusOf = async (uid: string) => (await q("SELECT status FROM users WHERE uid = :u", { u: uid }))[0].status;
const tokenRows = async (uid: string) => Number((await q("SELECT count(*) AS n FROM user_tokens WHERE uid = :u", { u: uid }))[0].n);
const healthy = (uid: string): Script => ({ player: { trackId: `${uid}-now`, isPlaying: true, progressMs: 5_000 }, recent: [] });

async function seedGrant(uid: string, refreshToken: string, expiresAt = 0) {
  const blob = encryptTokens(await tokenKeysReady(), uid, { accessToken: `at-${uid}`, refreshToken });
  await q("INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (:u, :b, :e, :g)", {
    u: uid,
    b: blob,
    e: expiresAt,
    g: NOW_S - 10 * 86_400,
  });
}

/** A sign-in's token write, as auth.ts's signIn event stores it. */
async function signInGrant(uid: Uid, refreshToken: string, fresh: boolean) {
  await appTokenStore().set(uid, { accessToken: `at-${uid}`, refreshToken, expiresAt: fresh ? NOW_S + 3_600 : 0 });
}

/** The token endpoint, scripted, then Spotify's data endpoints (tickSpotify) for the steps. */
function stubSpotify() {
  const data = tickSpotify({ [`at-${R}`]: healthy(R), [`at-${X}`]: healthy(X), [`at-${Y}`]: healthy(Y) }).fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith("https://accounts.spotify.com/api/token")) return data(input, init);
    const rt = (init?.body as URLSearchParams).get("refresh_token") ?? "";
    tokenCalls.push(rt);
    if (duringRefresh) await duringRefresh(rt);
    if (refuse.has(rt)) return Response.json({ error: "invalid_grant" }, { status: 400 });
    const uid = rt.split(":")[0];
    return Response.json({ access_token: `at-${uid}`, refresh_token: rt, expires_in: 3_600 });
  });
}

async function tickAt(...at: number[]) {
  const stores = { [R]: memoryStepStore(R), [X]: memoryStepStore(X), [Y]: memoryStepStore(Y) };
  let t = at[0];
  const { deps } = tickDeps({ now: () => t, stores, tokenFor: (uid) => core.tokenForTick(uid) });
  for (const x of at) {
    t = x;
    await runTick(deps, ZEN);
  }
}

function delDeps(clock: () => number): DeletionDeps {
  return {
    exec: execDeletionStatements,
    databases: async () => [R, X, Y].map((u) => `lb-u-${u}`).filter((n) => !destroyed.includes(n)),
    ownerOf: async (name) => (name.startsWith("lb-u-") && !destroyed.includes(name) ? name.slice("lb-u-".length) : null),
    destroy: async (name) => {
      destroyed.push(name);
    },
    telemetry: { deleteUser: async () => {}, appendLifecycle: async () => {} },
    now: clock,
    by: "test",
  };
}

/** The daily chores at `now`, with the real deletion job; its wait for the lease window advances
 *  the job's clock. */
function dayRun(now: number) {
  let clock = now;
  const deps: DailyDeps = {
    now: () => now,
    deleteAccount: (uid: string, from?: string) => runDeletion(uid, delDeps(() => clock), from),
    withdrawInvite: async () => ({ kind: "done" }),
    purgeDeparted: async () => {},
    reenableJobs: async () => "skipped",
    wait: async (ms) => {
      clock += ms;
    },
  };
  return runPhase4aChores(deps);
}

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  vi.stubEnv("TOKEN_KEYS", `v1:${randomBytes(32).toString("base64")}`);
  vi.stubEnv("SIGNUPS", "invite");
  stubCronSecrets();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  tokenCalls = [];
  refuse = new Set();
  duringRefresh = null;
  destroyed = [];
  await seedUser(db.raw(), { uid: R, status: "active", admin: true });
  await seedUser(db.raw(), { uid: X, status: "active" });
  await seedUser(db.raw(), { uid: Y, status: "active" });
  await seedGrant(R, `${R}:rt`, NOW_S + 86_400); // the admin's grant is fresh: no refresh
  await seedGrant(X, `${X}:rt`);
  await seedGrant(Y, `${Y}:rt`, NOW_S + 86_400); // fresh unless a test expires it
  // The production hook (auth.ts): stop the user and decide, then the row is discarded.
  core = createTokenCore(appTokenStore(), { onDeadGrant: (uid) => stopDeadGrant(uid, Date.now()) });
  stubSpotify();
});
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("lane 71808: no second refresh with a token Spotify refused", () => {
  it("invalid_grant makes no further token request with that refresh token: later ticks, another instance, day 4", async () => {
    refuse.add(`${X}:rt`);
    await tickAt(NOW, NOW + 11 * MIN, NOW + 20 * MIN, NOW + 60 * MIN);
    // Another instance (no in-process memo) serving X's open tab, and the library scan's read.
    const other = createTokenCore(appTokenStore(), { onDeadGrant: (uid) => stopDeadGrant(uid, Date.now()) });
    expect(await other.getValidAccessToken(X)).toBeNull();
    expect(await other.tokenForTick(X)).toBeNull();
    await dayRun(NOW + 3 * DAY + 60 * MIN);
    expect(tokenCalls.filter((rt) => rt === `${X}:rt`)).toEqual([`${X}:rt`]);
    expect(await tokenRows(X)).toBe(0);
    // Y and the admin were untouched.
    expect(await tokenRows(Y)).toBe(1);
    expect(await statusOf(Y)).toBe("active");
  });

  it("the request path: one refusal, the row discarded, nothing re-sent by a later request", async () => {
    refuse.add(`${X}:rt`);
    expect(await core.getValidAccessToken(X)).toBeNull();
    expect(await core.getValidAccessToken(X)).toBeNull();
    await tickAt(NOW + 11 * MIN, NOW + 20 * MIN);
    expect(tokenCalls).toEqual([`${X}:rt`]);
    expect(await tokenRows(X)).toBe(0);
    expect(await statusOf(X)).toBe("revoked");
  });

  it("a token a sign-in stores while the refused refresh is out is not cleared, and the user carries on", async () => {
    refuse.add(`${X}:rt`);
    duringRefresh = async (rt) => {
      if (rt === `${X}:rt`) await signInGrant(X, `${X}:rt2`, true);
    };
    await tickAt(NOW);
    const row = await appTokenStore().get(X as never);
    expect(row?.refreshToken).toBe(`${X}:rt2`);
    expect(await statusOf(X)).toBe("active");
    expect(tokenCalls).toEqual([`${X}:rt`]);
  });

  it("an expired grant a sign-in stored meanwhile is refreshed once with its own token, which is not a retry", async () => {
    refuse.add(`${X}:rt`);
    duringRefresh = async (rt) => {
      if (rt === `${X}:rt`) await signInGrant(X, `${X}:rt2`, false);
    };
    await tickAt(NOW);
    expect(tokenCalls).toEqual([`${X}:rt`, `${X}:rt2`]);
    expect((await appTokenStore().get(X as never))?.refreshToken).toBe(`${X}:rt2`);
    expect(await statusOf(X)).toBe("active");
  });

  it("one friend's invalid_grant is revoked at once and reaches the day-4 deletion without a confirmation call", async () => {
    refuse.add(`${X}:rt`);
    await tickAt(NOW);
    expect(await statusOf(X)).toBe("revoked");
    expect((await q("SELECT code FROM events WHERE uid = :u ORDER BY id", { u: X })).map((r) => r.code)).toEqual(["invalid-grant", "revoked"]);
    const out = await dayRun(NOW + 3 * DAY + 60 * MIN);
    expect(new Set(destroyed)).toEqual(new Set([`lb-u-${X}`]));
    expect(await statusOf(X)).toBe("deleted");
    expect(out.deletions).toContain("after the window done");
    expect(tokenCalls).toEqual([`${X}:rt`]);
  });

  it("a burst across users deletes no one: both refused in one tick", async () => {
    refuse.add(`${X}:rt`);
    refuse.add(`${Y}:rt`);
    await q("UPDATE user_tokens SET expires_at = 0 WHERE uid = :u", { u: Y });
    await tickAt(NOW, NOW + 11 * MIN, NOW + 20 * MIN);
    expect((await q("SELECT count(*) AS n FROM events WHERE code = 'grant-wide'"))[0].n).toBeGreaterThan(0);
    expect((await q("SELECT count(*) AS n FROM events WHERE code = 'revoked'"))[0].n).toBe(0);
    await dayRun(NOW + 3 * DAY + 60 * MIN);
    await dayRun(NOW + 5 * DAY);
    expect(destroyed).toEqual([]);
    expect(await statusOf(X)).toBe("needs_reconnect");
    expect(await statusOf(Y)).toBe("needs_reconnect");
    expect([...tokenCalls].sort()).toEqual([`${X}:rt`, `${Y}:rt`]);
  });

  it("a burst across users deletes no one: the second refused five hours after the first was revoked, on the request path", async () => {
    refuse.add(`${X}:rt`);
    refuse.add(`${Y}:rt`);
    await tickAt(NOW, NOW + 11 * MIN);
    expect(await statusOf(X)).toBe("revoked");
    // Y's open tab, five hours on: the request path records no grant-wide event.
    await stopDeadGrant(Y, NOW + 300 * MIN);
    const out = await dayRun(NOW + 3 * DAY + 60 * MIN);
    expect(destroyed).toEqual([]);
    expect(out.deletions).toContain("held:app-wide");
    expect(await statusOf(X)).toBe("needs_reconnect");
    expect(tokenCalls).toEqual([`${X}:rt`]);
  });

  it("signing in during the four days cancels the deletion, with no confirmation call before it", async () => {
    refuse.add(`${X}:rt`);
    await tickAt(NOW, NOW + 11 * MIN);
    expect(await statusOf(X)).toBe("revoked");
    const o = await resolveSignIn({ id: `sp-${X}`, account_id: `acct-${X}` }, NOW + 2 * DAY);
    expect(o.kind).toBe("allowed");
    await signInGrant(X, `${X}:rt2`, true);
    await dayRun(NOW + 3 * DAY + 60 * MIN);
    expect(destroyed).toEqual([]);
    expect(await statusOf(X)).toBe("active");
    expect((await appTokenStore().get(X as never))?.refreshToken).toBe(`${X}:rt2`);
    expect(tokenCalls).toEqual([`${X}:rt`]);
  });
});
