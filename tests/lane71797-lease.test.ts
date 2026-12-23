// Lane 71797, design c unit 1 (lane 71781 §4c, §6): the tick worker's credential lease,
// POST /api/cron/lease. The secret check (TICK_SECRET only, never a cron secret, unset or a copy of
// one opens nothing, the body unread on a refusal), issue (a 2-hour store token, current access
// tokens, a token within 60 s of expiry refreshed first by the real token-core), revocation (a
// revoked, removed or reconnecting user gets nothing), per-user isolation (a lease for A never
// yields B's token, even when the token read hands back B's), no refresh token in any reply, and
// the log (a row per user served, alarmed so the health check never mails it; no log, no tokens).
// Real app database (freshAppDb), real token-core over a memory token store, a scripted Spotify.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta, leasableUids, readHealth, recordLeases } from "@/lib/app-db";
import { leaseAuthorized } from "@/lib/cron-auth";
import { mintUid, type Uid } from "@/lib/identity";
import { runLease, STORE_LEASE_MS, type LeaseDeps, type LeaseReply } from "@/lib/tick-lease";
import { createTokenCore, RefreshError, type UserTokens } from "@/lib/token-core";
import { freshAppDb, memoryTokenStore, scriptedSpotify, seedUser } from "./isolation/harness";

const A: Uid = mintUid("aaaaaaaaaaaa");
const B: Uid = mintUid("bbbbbbbbbbbb");
const C: Uid = mintUid("cccccccccccc");
const NOW = Date.UTC(2026, 11, 19, 8, 0);
const TICK = "t".repeat(40);
const BEARER = `Bearer ${TICK}`;

let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string) => (await db.raw().execute(sql)).rows;

function deps(over: Partial<LeaseDeps> = {}): LeaseDeps {
  return {
    now: () => NOW,
    authorized: leaseAuthorized,
    signups: () => "invite",
    friendsLinking: () => false,
    leasable: leasableUids,
    tokenFor: async (uid) => ({ uid, accessToken: `at-${uid}`, refreshToken: `rt-${uid}`, expiresAt: NOW / 1000 + 3600 }),
    mintStoreToken: async () => "store-jwt",
    telemetryToken: () => "tele-jwt",
    record: recordLeases,
    ...over,
  };
}
const body = (b: unknown) => async () => b;

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  await seedUser(db.raw(), { uid: A, status: "active", admin: true });
  await seedUser(db.raw(), { uid: B, status: "active" });
  vi.stubEnv("TICK_SECRET", TICK);
  vi.stubEnv("CRON_SECRET", "zen-secret");
  vi.stubEnv("CRON_SECRET_EXT", "ext-secret");
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the secret check", () => {
  it("answers 401 to no header, either cron secret and a wrong one, and reads no body", async () => {
    for (const auth of [null, "Bearer zen-secret", "Bearer ext-secret", `Bearer ${TICK}x`, TICK]) {
      const read = vi.fn(async () => ({ uids: [A] }));
      const r = await runLease(deps(), auth, read);
      expect(r.status, String(auth)).toBe(401);
      expect(read).not.toHaveBeenCalled();
    }
    expect((await runLease(deps(), BEARER, body({ uids: [A] }))).status).toBe(200);
  });

  it("opens to nobody when TICK_SECRET is unset or equals a cron secret", async () => {
    vi.stubEnv("TICK_SECRET", "");
    expect((await runLease(deps(), "Bearer ", body({}))).status).toBe(401);
    vi.stubEnv("TICK_SECRET", "zen-secret");
    expect((await runLease(deps(), "Bearer zen-secret", body({}))).status).toBe(401);
    vi.stubEnv("TICK_SECRET", "ext-secret");
    expect((await runLease(deps(), "Bearer ext-secret", body({}))).status).toBe(401);
  });

  it("rotating TICK_SECRET cuts the old one off", async () => {
    expect((await runLease(deps(), BEARER, body({ uids: [A] }))).status).toBe(200);
    vi.stubEnv("TICK_SECRET", "r".repeat(40));
    expect((await runLease(deps(), BEARER, body({ uids: [A] }))).status).toBe(401);
    expect((await runLease(deps(), `Bearer ${"r".repeat(40)}`, body({ uids: [A] }))).status).toBe(200);
  });

  it("refuses a malformed body: a uid of the wrong shape, too many uids, a non-boolean store", async () => {
    for (const b of [null, { uids: ["A"] }, { uids: Array.from({ length: 33 }, () => A) }, { store: "yes" }, { uids: A }]) {
      expect((await runLease(deps(), BEARER, body(b))).status, JSON.stringify(b)).toBe(400);
    }
  });
});

describe("issue and expiry", () => {
  it("a store lease is a 2-hour token with the telemetry token beside it", async () => {
    const r = await runLease(deps(), BEARER, body({ store: true }));
    expect(r.status).toBe(200);
    expect((r.body as LeaseReply).store).toEqual({ token: "store-jwt", expiresAt: NOW + STORE_LEASE_MS, telemetryToken: "tele-jwt" });
    expect(STORE_LEASE_MS).toBe(2 * 3_600_000);
  });

  it("a failed mint answers the tokens and says the store failed", async () => {
    const r = await runLease(deps({ mintStoreToken: async () => Promise.reject(new Error("platform 500")) }), BEARER, body({ store: true, uids: [A] }));
    const reply = r.body as LeaseReply;
    expect(r.status).toBe(200);
    expect(reply.store).toBeUndefined();
    expect(reply.storeError).toBe("mint-failed");
    expect(reply.tokens.map((t) => t.uid)).toEqual([A]);
  });

  it("through the real token-core: a fresh token is returned as stored, one within 60 s of expiry is refreshed first", async () => {
    const spotify = scriptedSpotify({ rotate: true });
    vi.stubGlobal("fetch", spotify.fetch);
    const nowS = Math.floor(Date.now() / 1000);
    const tokens = memoryTokenStore({
      [A]: { accessToken: "a-fresh", refreshToken: "rt-a", expiresAt: nowS + 1800 },
      [B]: { accessToken: "b-stale", refreshToken: "rt-b", expiresAt: nowS + 30 },
    });
    const core = createTokenCore(tokens.store);
    const r = await runLease(deps({ tokenFor: core.tokenForTick }), BEARER, body({ uids: [A, B] }));
    const reply = r.body as LeaseReply;
    expect(reply.tokens.find((t) => t.uid === A)).toEqual({ uid: A, accessToken: "a-fresh", expiresAt: nowS + 1800 });
    const b = reply.tokens.find((t) => t.uid === B)!;
    expect(b.accessToken).toBe("at:rt-b");
    expect(b.expiresAt).toBeGreaterThan(nowS + 3000);
    expect(spotify.calls.filter((c) => c.url.startsWith("https://accounts.spotify.com/api/token")).map((c) => c.refreshToken)).toEqual(["rt-b"]);
    // B's refresh rotated its refresh token to rt-b+, which the store now holds. No refresh token,
    // stored or rotated, ever leaves: the entries carry uid, access token and expiry only (B's
    // access token is the scripted at:<refresh token it was minted from>).
    expect(tokens.rows.get(B)?.refreshToken).toBe("rt-b+");
    expect(reply.tokens.every((t) => Object.keys(t).sort().join() === "accessToken,expiresAt,uid")).toBe(true);
    expect(JSON.stringify(r.body)).not.toMatch(/"rt-a"|rt-b\+|refresh/i);
  });
});

describe("revocation and dead grants", () => {
  it("a revoked, removed or reconnecting user, or one with no users row, gets nothing", async () => {
    await seedUser(db.raw(), { uid: C, status: "revoked" });
    const tokenFor = vi.fn(deps().tokenFor);
    const r = await runLease(deps({ tokenFor }), BEARER, body({ uids: [A, C, mintUid("dddddddddddd")] }));
    const reply = r.body as LeaseReply;
    expect(reply.tokens.map((t) => t.uid)).toEqual([A]);
    expect(reply.refused).toEqual(
      expect.arrayContaining([
        { uid: C, code: "not-leasable" },
        { uid: "dddddddddddd", code: "not-leasable" },
      ]),
    );
    expect(tokenFor.mock.calls.map((c) => c[0])).toEqual([A]);
    for (const status of ["removed", "needs_reconnect", "deleting"]) {
      await db.raw().execute({ sql: "UPDATE users SET status = :s WHERE uid = :u", args: { s: status, u: B } });
      const again = (await runLease(deps(), BEARER, body({ uids: [B] }))).body as LeaseReply;
      expect(again.tokens, status).toEqual([]);
      expect(again.refused, status).toEqual([{ uid: B, code: "not-leasable" }]);
    }
  });

  it("under SIGNUPS=owner only the admin is leased", async () => {
    const r = (await runLease(deps({ signups: () => "owner" }), BEARER, body({ uids: [A, B] }))).body as LeaseReply;
    expect(r.tokens.map((t) => t.uid)).toEqual([A]);
    expect(r.refused).toEqual([{ uid: B, code: "not-leasable" }]);
  });

  it("names Vercel's FRIENDS_LINKING, as it names SIGNUPS, for the worker's delivery (docs/FRIENDS.md §10)", async () => {
    for (const on of [true, false]) {
      const r = (await runLease(deps({ friendsLinking: () => on }), BEARER, body({ uids: [A] }))).body as LeaseReply;
      expect(r.friendsLinking).toBe(on);
    }
  });

  it("each token failure is coded as the step would code it", async () => {
    const tokenFor = async (uid: Uid): Promise<UserTokens | null> => {
      if (uid === A) throw new RefreshError(true, "invalid_grant");
      return null;
    };
    const r = (await runLease(deps({ tokenFor }), BEARER, body({ uids: [A, B] }))).body as LeaseReply;
    expect(r.refused).toEqual(
      expect.arrayContaining([
        { uid: A, code: "invalid-grant" },
        { uid: B, code: "no-token" },
      ]),
    );
    expect(r.tokens).toEqual([]);
  });
});

describe("per-user isolation", () => {
  it("a lease for A answers A's token alone", async () => {
    const r = (await runLease(deps(), BEARER, body({ uids: [A] }))).body as LeaseReply;
    expect(r.tokens).toEqual([{ uid: A, accessToken: `at-${A}`, expiresAt: NOW / 1000 + 3600 }]);
    expect(JSON.stringify(r)).not.toContain(`at-${B}`);
  });

  it("a token read that hands back B's token for A is refused, and B's token is not in the reply", async () => {
    const crossed = async (): Promise<UserTokens> => ({ uid: B, accessToken: `at-${B}`, refreshToken: "rt", expiresAt: NOW / 1000 + 3600 });
    const r = (await runLease(deps({ tokenFor: crossed }), BEARER, body({ uids: [A] }))).body as LeaseReply;
    expect(r.tokens).toEqual([]);
    expect(r.refused).toEqual([{ uid: A, code: "owner-mismatch" }]);
    expect(JSON.stringify(r)).not.toContain(`at-${B}`);
  });
});

describe("the log", () => {
  it("one lease row per user served and one per store token, which the health check never reports", async () => {
    await runLease(deps(), BEARER, body({ store: true, uids: [A, B] }));
    const rows = await q("SELECT uid, code, alarmed FROM events ORDER BY code, uid");
    expect(rows.map((r) => [r.uid, r.code, r.alarmed])).toEqual([
      [A, "lease", 1],
      [B, "lease", 1],
      [null, "lease-store", 1],
    ]);
    expect((await readHealth(NOW)).app.events).toEqual({});
  });

  it("a call the log cannot record hands out nothing", async () => {
    const r = await runLease(deps({ record: async () => Promise.reject(new Error("store down")) }), BEARER, body({ store: true, uids: [A] }));
    expect(r.status).toBe(503);
    expect(JSON.stringify(r.body)).not.toMatch(/at-|store-jwt|tele-jwt/);
  });

  it("a refused secret writes no row", async () => {
    await runLease(deps(), "Bearer nope", body({ uids: [A] }));
    expect(await q("SELECT * FROM events")).toEqual([]);
  });
});

describe("the route", () => {
  it("POST /api/cron/lease answers no-store, 401 without the secret", async () => {
    const { POST } = await import("@/app/api/cron/lease/route");
    const res = await POST(new Request("http://x/api/cron/lease", { method: "POST", body: "{}", headers: { authorization: "Bearer zen-secret" } }));
    expect(res.status).toBe(401);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
});
