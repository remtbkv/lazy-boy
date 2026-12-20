// Finding 71736 F5 (lane 71765): the hourly health check is red while any token blob is under a key
// other than TOKEN_KEYS' first, so a rotation reads as unfinished until the daily chore has moved
// every blob, and a list whose first key is not the one the blobs use cannot read green. Three
// users and two keys, through the route (the harness of tests/isolation/health-4a.test.ts: the
// budget, the meter and the owner's capture healthy, so every red below is the token count). The
// setup and each case get 60 s: on a loaded machine five route calls ran past vitest's 15 s default.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta } from "@/lib/app-db";
import { healthVerdict } from "@/lib/health";
import { mintUid } from "@/lib/identity";
import { tokenKeysReady } from "@/lib/token-keys";
import { rekeyTokens } from "@/lib/token-rekey";
import { appTokenStore } from "@/lib/token-store-app";
import { A, B, FAR, freshAppDb, seedUser } from "./isolation/harness";

vi.mock("@/lib/db", async (orig) => ({
  ...(await orig<typeof import("@/lib/db")>()),
  getBudgetMode: async () => "normal",
  readMeter: async () => ({ cpuUs: 0, invocations: 1, bytes: 0, lastAt: Date.now() }),
}));
vi.mock("@/lib/capture-read", () => ({
  readCapture: async () => ({ health: { ok: true, staleForMs: 60_000, reason: null }, rpCooldownUntil: 0 }),
}));

const C = mintUid("cccccccccccc");
const v1 = `v1:${randomBytes(32).toString("base64")}`;
const v2 = `v2:${randomBytes(32).toString("base64")}`;
let db: ReturnType<typeof freshAppDb>;
const call = async () => {
  const { GET } = await import("@/app/api/cron/health/route");
  const r = await GET(new Request("http://x/api/cron/health", { headers: { authorization: "Bearer zen-secret" } }));
  return { status: r.status, body: await r.json() };
};

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  vi.stubEnv("CRON_SECRET", "zen-secret");
  vi.stubEnv("OWNER_UID", A);
  vi.spyOn(console, "error").mockImplementation(() => {});
  await db.raw().execute({ sql: "INSERT INTO app_meta (key, value) VALUES ('daily_at', ?)", args: [String(Date.now())] });
  // Both pingers a minute ago (lane 71789, 71784 F6). No convention mark on the admin's store, as no quota_pace: unchecked (F5).
  for (const k of ["tick_at:zenbook", "tick_at:ext"]) {
    await db.raw().execute({ sql: "INSERT INTO app_meta (key, value) VALUES (?, ?)", args: [k, String(Date.now() - 60_000)] });
  }
  vi.stubEnv("TOKEN_KEYS", v1);
  await tokenKeysReady();
  await seedUser(db.raw(), { uid: A, status: "active", admin: true });
  // Activated just now, so 71806-F1's two-hour friend-capture clock has not run out.
  await seedUser(db.raw(), { uid: B, status: "active", statusAt: Date.now() });
  await seedUser(db.raw(), { uid: C, status: "active", statusAt: Date.now() });
  const store = appTokenStore();
  await store.set(A, { accessToken: "at-A", refreshToken: "rt-A", expiresAt: FAR });
  await store.set(B, { accessToken: "at-B", refreshToken: "rt-B", expiresAt: FAR });
}, 60_000);
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("health while a rotation is unfinished", () => {
  it("green with every blob under the first key; red token-key once a new key goes first; green again after the chore", async () => {
    expect(await call()).toEqual({ status: 200, body: { ok: true, reasons: [], unchecked: ["quota-pace", "convention"] } });

    vi.stubEnv("TOKEN_KEYS", `${v2},${v1}`);
    await appTokenStore().set(C, { accessToken: "at-C", refreshToken: "rt-C", expiresAt: FAR });
    const red = await call();
    expect(red).toEqual({ status: 500, body: { ok: false, reasons: ["token-key"], unchecked: ["quota-pace", "convention"] } });
    expect(await db.raw().execute("SELECT value FROM app_meta WHERE key LIKE 'health_red:%'").then((r) => r.rows.map((x) => x.value))).toEqual(["token-key"]);
    // Red at every check until the blobs move, not once like an event.
    expect((await call()).status).toBe(500);

    expect(await rekeyTokens()).toBe("rekeyed 2; busy 0; failed 0; by key v2:3");
    expect(await call()).toEqual({ status: 200, body: { ok: true, reasons: [], unchecked: ["quota-pace", "convention"] } });
  }, 60_000);

  it("the key placed last reads red: the blobs are under v1 and v2 is first", async () => {
    vi.stubEnv("TOKEN_KEYS", `${v2},${v1}`);
    expect((await call()).body.reasons).toEqual(["token-key"]);
  }, 60_000);

  it("TOKEN_KEYS unset or malformed leaves the count unchecked, never green or red", async () => {
    vi.stubEnv("TOKEN_KEYS", "");
    expect(await call()).toEqual({ status: 200, body: { ok: true, reasons: [], unchecked: ["quota-pace", "convention", "token-key"] } });
    vi.stubEnv("TOKEN_KEYS", "v1");
    expect((await call()).body.unchecked).toEqual(["quota-pace", "convention", "token-key"]);
  }, 60_000);
});

describe("healthVerdict's token-key input", () => {
  const base = { isolationEvents: 0, ownerCapture: { ok: true, staleForMs: 0, reason: null }, dailyAgeMs: 0, quotaAhead: false, budgetMode: "normal" as const, meterAgeMs: 0 };
  it("red above zero, green at zero, unchecked when null, not checked when absent", () => {
    expect(healthVerdict({ ...base, offFirstKey: 1 })).toEqual({ ok: false, reasons: ["token-key"], unchecked: [] });
    expect(healthVerdict({ ...base, offFirstKey: 0 })).toEqual({ ok: true, reasons: [], unchecked: [] });
    expect(healthVerdict({ ...base, offFirstKey: null })).toEqual({ ok: true, reasons: [], unchecked: ["token-key"] });
    expect(healthVerdict(base)).toEqual({ ok: true, reasons: [], unchecked: [] });
  });
});
