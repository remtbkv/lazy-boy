// Finding 71736 F5 (lane 71765): PLAN.md §5.3's rotation, three users and two keys in a throwaway
// app database. A signed in under v1 (the admin), B under v1 and then stopped (needs_reconnect, so
// never leased and never refreshed), C under v2 once v2 went first. Known answers:
//   - the count by key prefix reads v1:2, v2:1, two blobs off the first key;
//   - the daily chore (token-rekey.ts) writes A's and B's blobs under v2, leaves C's byte for byte,
//     keeps every expires_at and granted_at, and each user reads back their own tokens with v1 gone;
//   - a key list that drops a key still in use refuses to serve and touches nothing;
//   - a new key placed last moves nothing to it, and the drop that would follow is refused;
//   - a held refresh lease, or a blob that does not decrypt, leaves that row for the next run.
// The setup and each case get 60 s: on a loaded machine the store round trips ran past vitest's
// 10 s hook and 15 s test defaults.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireAppLock, countTokenBlobsByKey, releaseAppLock } from "@/lib/app-db";
import { mintUid, type Uid } from "@/lib/identity";
import { blobsOffFirstKey, TokenKeyError, tokenKeysReady } from "@/lib/token-keys";
import { rekeyTokens } from "@/lib/token-rekey";
import { appTokenStore } from "@/lib/token-store-app";
import { A, B, FAR, freshAppDb, seedUser } from "./isolation/harness";

const C: Uid = mintUid("cccccccccccc");
const v1 = `v1:${randomBytes(32).toString("base64")}`;
const v2 = `v2:${randomBytes(32).toString("base64")}`;
const tokensOf = (uid: Uid, i: number) => ({ accessToken: `at-${uid}`, refreshToken: `rt-${uid}`, expiresAt: FAR - i });

let db: ReturnType<typeof freshAppDb>;
let errors: string[];
type Row = { uid: string; blob: string; expiresAt: number; grantedAt: number };
const tokenRows = async (): Promise<Row[]> =>
  (await db.raw().execute("SELECT uid, blob, expires_at, granted_at FROM user_tokens ORDER BY uid")).rows.map((r) => ({
    uid: String(r.uid),
    blob: String(r.blob),
    expiresAt: Number(r.expires_at),
    grantedAt: Number(r.granted_at),
  }));
const statuses = async () => (await db.raw().execute("SELECT status FROM users ORDER BY uid")).rows.map((r) => String(r.status));
const events = async () => (await db.raw().execute("SELECT code FROM events")).rows;

beforeEach(async () => {
  db = freshAppDb();
  errors = [];
  vi.spyOn(console, "error").mockImplementation((...a) => void errors.push(a.join(" ")));
  vi.stubEnv("TOKEN_KEYS", v1);
  await tokenKeysReady(); // first open: schema, then v1's sentinel
  await seedUser(db.raw(), { uid: A, status: "active", admin: true });
  await seedUser(db.raw(), { uid: B, status: "active" });
  await seedUser(db.raw(), { uid: C, status: "active" });
  const store = appTokenStore();
  await store.set(A, tokensOf(A, 1));
  await store.set(B, tokensOf(B, 2));
  await db.raw().execute({ sql: "UPDATE users SET status = 'needs_reconnect' WHERE uid = ?", args: [B] });
  vi.stubEnv("TOKEN_KEYS", `${v2},${v1}`); // the rotation's first step: the new key first
  await store.set(C, tokensOf(C, 3));
}, 60_000);
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("the count of blobs by key prefix", () => {
  it("reads v1:2, v2:1, and two blobs off the first key", async () => {
    expect((await tokenRows()).map((r) => r.blob.slice(0, 3))).toEqual(["v1.", "v1.", "v2."]);
    expect(await countTokenBlobsByKey()).toEqual({ v1: 2, v2: 1 });
    expect(await blobsOffFirstKey()).toBe(2);
  }, 60_000);

  it("is null when TOKEN_KEYS names no first key, and counts against whichever key is first", async () => {
    vi.stubEnv("TOKEN_KEYS", "");
    expect(await blobsOffFirstKey()).toBeNull();
    vi.stubEnv("TOKEN_KEYS", "v1:short");
    expect(await blobsOffFirstKey()).toBeNull();
    vi.stubEnv("TOKEN_KEYS", `${v1},${v2}`);
    expect(await blobsOffFirstKey()).toBe(1);
  }, 60_000);
});

describe("the daily chore re-encrypts every blob under the first key", () => {
  it("moves A's and B's blobs to v2, leaves C's as it was, and every user reads their own tokens with v1 dropped", async () => {
    const before = await tokenRows();
    expect(await rekeyTokens()).toBe("rekeyed 2; busy 0; failed 0; by key v2:3");
    const after = await tokenRows();
    expect(after.map((r) => r.blob.slice(0, 3))).toEqual(["v2.", "v2.", "v2."]);
    expect(after[0].blob).not.toBe(before[0].blob);
    expect(after[1].blob).not.toBe(before[1].blob);
    expect(after[2].blob).toBe(before[2].blob);
    expect(after.map((r) => [r.uid, r.expiresAt, r.grantedAt])).toEqual(before.map((r) => [r.uid, r.expiresAt, r.grantedAt]));
    expect(await countTokenBlobsByKey()).toEqual({ v2: 3 });
    expect(await blobsOffFirstKey()).toBe(0);
    expect(await statuses()).toEqual(["active", "needs_reconnect", "active"]);

    // The rotation's last step: v1 dropped. Every user still reads their own pair.
    vi.stubEnv("TOKEN_KEYS", v2);
    expect((await tokenKeysReady()).map((k) => k.id)).toEqual(["v2"]);
    const store = appTokenStore();
    for (const [i, uid] of [A, B, C].entries()) expect(await store.get(uid)).toMatchObject(tokensOf(uid, i + 1));
    // A second run has nothing to do.
    expect(await rekeyTokens()).toBe("rekeyed 0; busy 0; failed 0; by key v2:3");
    expect(await events()).toEqual([]);
  }, 60_000);

  it("a held refresh lease leaves that user for the next run", async () => {
    const lock = `lock:spotify_refresh:${B}`;
    const owner = await acquireAppLock(lock, 30_000);
    expect(owner).not.toBeNull();
    expect(await rekeyTokens()).toBe("rekeyed 1; busy 1; failed 0; by key v1:1,v2:2");
    expect((await tokenRows()).map((r) => r.blob.slice(0, 3))).toEqual(["v2.", "v1.", "v2."]);
    await releaseAppLock(lock, owner!);
    expect(await rekeyTokens()).toBe("rekeyed 1; busy 0; failed 0; by key v2:3");
  }, 60_000);

  it("a blob that does not decrypt is left as it is, counted failed and logged without the blob", async () => {
    // A's ciphertext grafted into B's row: B's associated data does not authenticate it.
    const [a] = await tokenRows();
    await db.raw().execute({ sql: "UPDATE user_tokens SET blob = ? WHERE uid = ?", args: [a.blob, B] });
    expect(await rekeyTokens()).toBe("rekeyed 1; busy 0; failed 1; by key v1:1,v2:2");
    expect((await tokenRows())[1].blob).toBe(a.blob);
    expect(errors.some((e) => e.includes(`[rekey] ${B}: token blob does not decrypt`))).toBe(true);
    expect(errors.join("\n")).not.toContain(a.blob.slice(3, 40));
    // The lease was given back: the next run reaches B again.
    expect(await acquireAppLock(`lock:spotify_refresh:${B}`, 30_000)).not.toBeNull();
  }, 60_000);
});

describe("a key list that drops a key still in use refuses to serve", () => {
  it("v1 dropped while A and B are under it: every read refuses, nothing is written, users stay as they were", async () => {
    const before = await tokenRows();
    vi.stubEnv("TOKEN_KEYS", v2);
    await expect(tokenKeysReady()).rejects.toThrow("TOKEN_KEYS: key v1 is not listed, and 2 token blob(s) still use it");
    await expect(appTokenStore().get(C)).rejects.toBeInstanceOf(TokenKeyError);
    await expect(rekeyTokens()).rejects.toBeInstanceOf(TokenKeyError);
    expect(errors.some((e) => /key v1 is not listed.*refusing to serve/.test(e))).toBe(true);
    expect(await tokenRows()).toEqual(before);
    expect(await statuses()).toEqual(["active", "needs_reconnect", "active"]);
    expect(await events()).toEqual([]);

    // The other way round: v2 dropped while C is under it.
    vi.stubEnv("TOKEN_KEYS", v1);
    await expect(tokenKeysReady()).rejects.toThrow("TOKEN_KEYS: key v2 is not listed, and 1 token blob(s) still use it");

    // Both keys listed again: the same database serves.
    vi.stubEnv("TOKEN_KEYS", `${v2},${v1}`);
    expect((await tokenKeysReady()).map((k) => k.id)).toEqual(["v2", "v1"]);
    expect(await appTokenStore().get(A)).toMatchObject(tokensOf(A, 1));
  }, 60_000);

  it("a new key placed last moves nothing to it, and dropping the old key after that is refused", async () => {
    vi.stubEnv("TOKEN_KEYS", `${v1},${v2}`);
    expect(await rekeyTokens()).toBe("rekeyed 1; busy 0; failed 0; by key v1:3");
    expect(await blobsOffFirstKey()).toBe(0);
    vi.stubEnv("TOKEN_KEYS", v2);
    await expect(tokenKeysReady()).rejects.toThrow("TOKEN_KEYS: key v1 is not listed, and 3 token blob(s) still use it");
  }, 60_000);
});
