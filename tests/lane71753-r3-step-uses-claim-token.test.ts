// Lane 71753, row R3 of lane 71734's table: the step uses the claim's token. The claim already
// returns each leased user's `user_tokens` blob and expiry (app-db.ts CLAIMED_COLS); the step's
// token getter read the row again (tick.ts boundToken), once per user per tick. Now it starts
// from the claimed blob when it has over a minute left, and any decrypt or owner failure falls
// back to the store's read with the same step codes. Real app database, real encrypted token
// store under a test key, the production tokenFromClaim (tick-deps.ts), a Spotify scripted per
// bearer (tests/isolation/tick-harness.ts).
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ tokenForTick: async () => null }));

const { getAppMeta } = await import("@/lib/app-db");
const { mintUid } = await import("@/lib/identity");
const { runTick } = await import("@/lib/sync/tick");
const { liveTickDeps } = await import("@/lib/sync/tick-deps");
const { createTokenCore } = await import("@/lib/token-core");
const { appTokenStore } = await import("@/lib/token-store-app");
const { freshAppDb, seedUser } = await import("./isolation/harness");
const { ZEN, memoryStepStore, stubCronSecrets, tickDeps, tickSpotify } = await import("./isolation/tick-harness");

const UIDS = ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc", "dddddddddddd", "eeeeeeeeeeee", "ffffffffffff"].map(mintUid);
const [ADMIN, F1, F2] = UIDS;
const NOW = Date.UTC(2026, 11, 19, 12, 0);
const FAR = 4_000_000_000;
const EXPIRED = 1_000;

let db: ReturnType<typeof freshAppDb>;
let reads: string[];
let stores: Record<string, ReturnType<typeof memoryStepStore>>;
const fromClaim = () => liveTickDeps().tokenFromClaim!;

function deps(withClaim: boolean) {
  const core = createTokenCore(appTokenStore());
  const { deps: d } = tickDeps({
    now: () => NOW,
    stores,
    tokenFor: async (uid) => {
      reads.push(uid);
      return core.tokenForTick(uid);
    },
  });
  if (withClaim) d.tokenFromClaim = fromClaim();
  return d;
}

async function tick(withClaim: boolean) {
  await db.raw().execute("UPDATE sync_state SET next_probe_at = 0, lease_owner = NULL, lease_until = NULL, failures = 0");
  await db.raw().execute("DELETE FROM app_meta WHERE key = 'tick_at'");
  const r = await runTick(deps(withClaim), ZEN);
  return Object.fromEntries(r.detail!.steps.map((s) => [s.uid, s.outcome]));
}

beforeEach(async () => {
  db = freshAppDb();
  vi.stubEnv("TOKEN_KEYS", `v1:${randomBytes(32).toString("base64")}`);
  vi.stubEnv("SPOTIFY_CLIENT_ID", "cid");
  vi.stubEnv("SPOTIFY_CLIENT_SECRET", "cs");
  await getAppMeta("schema_version");
  const store = appTokenStore();
  for (const [i, uid] of UIDS.entries()) {
    await seedUser(db.raw(), { uid, status: "active", admin: i === 0 });
    await store.set(uid, { accessToken: `at-${uid}`, refreshToken: `rt-${uid}`, expiresAt: FAR });
  }
  stores = Object.fromEntries(UIDS.map((u) => [u, memoryStepStore(u)]));
  const spotify = tickSpotify(Object.fromEntries(UIDS.map((u) => [`at-${u}`, { player: null, recent: [] }])));
  vi.stubGlobal("fetch", spotify.fetch);
  stubCronSecrets();
  reads = [];
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
}, 60_000);
afterEach(() => {
  db.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("R3: the step starts from the claim's token", { timeout: 60_000 }, () => {
  it("a tick of six fresh users makes zero user_tokens reads, and each step is ok on its own bearer", async () => {
    const codes = await tick(true);
    expect(codes).toEqual(Object.fromEntries(UIDS.map((u) => [u, "ok"])));
    expect(reads).toEqual([]);
  });

  it("without the claim's token every step reads its row (the old path)", async () => {
    await tick(false);
    expect(reads.sort()).toEqual([...UIDS].sort());
  });

  it("an expired blob takes the old path, which refreshes it; the step code is the same", async () => {
    await db.raw().execute({ sql: "UPDATE user_tokens SET expires_at = ? WHERE uid = ?", args: [EXPIRED, F1] });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("accounts.spotify.com")) return Response.json({ access_token: `at-${F1}`, expires_in: 3600 });
      return tickSpotify(Object.fromEntries(UIDS.map((u) => [`at-${u}`, { player: null, recent: [] }]))).fetch(input, init);
    });
    const codes = await tick(true);
    expect(reads).toEqual([F1]);
    expect(codes[F1]).toBe("ok");
  });

  it("a blob that does not decrypt falls back to the store's read, with the same code as before", async () => {
    await db.raw().execute({ sql: "UPDATE user_tokens SET blob = 'v1.AAAAnotablob' WHERE uid = ?", args: [F1] });
    const withClaim = await tick(true);
    expect(reads).toEqual([F1]);
    reads = [];
    const without = await tick(false);
    expect(withClaim[F1]).toBe("decrypt");
    expect(withClaim).toEqual(without);
  });

  it("someone else's blob in a user's row (an owner failure) falls back, with the same code as before", async () => {
    const other = (await db.raw().execute({ sql: "SELECT blob FROM user_tokens WHERE uid = ?", args: [F2] })).rows[0].blob;
    await db.raw().execute({ sql: "UPDATE user_tokens SET blob = ? WHERE uid = ?", args: [other, F1] });
    const withClaim = await tick(true);
    expect(reads).toEqual([F1]);
    reads = [];
    const without = await tick(false);
    expect(withClaim[F1]).toBe("decrypt");
    expect(withClaim).toEqual(without);
  });

  it("a claim token naming another uid is not used: the step reads its own row", async () => {
    const d = deps(false);
    d.tokenFromClaim = async (uid, blob, expiresAt) => ({ ...(await fromClaim()(uid, blob, expiresAt))!, uid: uid === F1 ? F2 : uid });
    await db.raw().execute("DELETE FROM app_meta WHERE key = 'tick_at'");
    const r = await runTick(d, ZEN);
    expect(reads).toEqual([F1]);
    expect(r.detail!.steps.every((s) => s.outcome === "ok")).toBe(true);
  });

  it("under LB_TOKEN_ROLLBACK=1 the admin's step reads through the store (token-move.ts writes his plaintext back there)", async () => {
    vi.stubEnv("LB_TOKEN_ROLLBACK", "1");
    vi.stubEnv("OWNER_UID", ADMIN);
    const blob = String((await db.raw().execute({ sql: "SELECT blob FROM user_tokens WHERE uid = ?", args: [ADMIN] })).rows[0].blob);
    expect(await fromClaim()(ADMIN, blob, FAR)).toBeNull();
    const fb = String((await db.raw().execute({ sql: "SELECT blob FROM user_tokens WHERE uid = ?", args: [F1] })).rows[0].blob);
    expect(await fromClaim()(F1, fb, FAR)).toMatchObject({ uid: F1, accessToken: `at-${F1}` });
  });
});
