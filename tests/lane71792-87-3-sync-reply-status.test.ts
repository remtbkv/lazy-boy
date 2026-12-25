// Lane 71792, finding 71787-3, the server's half: every /api/sync 200 from a step carries Home's two
// status lines as they stand (`capture`: the recently-played cooldown and the capture health), so an
// open Home follows them instead of keeping its first render's. The client's half is
// tests/lane71792-87-3-home-lines.test.ts.
//
// Set up as tests/open-app-sync.test.ts is: the real route, the real app database, the owner's
// store (the throwaway file), the real Spotify client against a scripted fetch.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { pagePost } from "./page-user";

process.env.TOKEN_KEYS = `v1:${Buffer.alloc(32, 5).toString("base64")}`;

const w = vi.hoisted(() => ({ cookies: new Map<string, string>(), headers: new Headers() }));

vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (n: string) => (w.cookies.has(n) ? { name: n, value: w.cookies.get(n) } : undefined) }),
  headers: async () => w.headers,
}));
vi.mock("next/server", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  after: (task: (() => unknown) | Promise<unknown>) => void Promise.resolve().then(() => (typeof task === "function" ? task() : task)),
}));
vi.mock("@/lib/require-user", async () => {
  const { mintUid } = await import("@/lib/identity");
  return { requireRouteUser: async () => ({ uid: mintUid(process.env.OWNER_UID as string), admin: true }) };
});
// No Spotify call is expected: every case is the timer while the cron's ticks run.
vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
  throw new Error(`unexpected fetch ${String(input)}`);
});

const appDb = await import("@/lib/app-db");
const { createClient } = await import("@libsql/client");
const { appTokenStore } = await import("@/lib/token-store-app");
const { mintUid } = await import("@/lib/identity");
const { forUserAt } = await import("@/lib/db");
const { POST } = await import("@/app/api/sync/route");

const OWNER = mintUid(process.env.OWNER_UID as string);
// Names his database for forUser, as the identity read would (the gate is stubbed).
forUserAt(OWNER, "lazyboy");
const MIN = 60_000;
let raw: import("@libsql/client").Client;
const base = Date.parse("2026-12-19T15:00:00Z");

type Reply = { ok: boolean; ran: boolean; reason?: string; capture?: { health: { ok: boolean; staleForMs: number | null; reason: string | null } | null; rpCooldownUntil: number } | null };
const timer = async () => {
  w.headers = new Headers({ "x-sync": "timer" });
  return (await (await POST(pagePost())).json()) as Reply;
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: base });
  await appDb.getAppMeta("schema_version");
  raw ??= createClient({ url: appDb.appDatabaseUrl(), intMode: "number" });
  for (const t of ["user_tokens", "sync_state", "events", "users"]) await raw.execute(`DELETE FROM ${t}`);
  await raw.execute("DELETE FROM app_meta WHERE key NOT IN ('schema_version', 'min_reader') AND key NOT LIKE 'sentinel:%'");
  await raw.execute({
    sql: `INSERT INTO users (uid, account_id, spotify_id, db_name, status, status_at, is_admin, session_epoch, invited_at)
          VALUES (?, 'acct-rem', 'rem-spotify', 'lazyboy', 'active', 0, 1, 0, 0)`,
    args: [OWNER],
  });
  await appTokenStore().set(OWNER, { accessToken: "at-rem", refreshToken: "rt-rem", expiresAt: Math.floor(base / 1000) + 7_200 });
  await appDb.setAppMeta(`token_copy:${OWNER}`, "copied");
  // The cron ticked a minute ago, so the timer runs no step and stamps nothing.
  // Converge's timer reads claim_at (lane 71773).
  await appDb.setAppMeta("claim_at", String(base - MIN));
});

const syncState = (lastOkAt: number | null) =>
  raw.execute({
    sql: "INSERT INTO sync_state (uid, state, next_probe_at, next_rescan_at, last_ok_at) VALUES (?, 'idle', ?, ?, ?)",
    args: [OWNER, base + 10 * MIN, base + 86_400_000, lastOkAt],
  });

describe("71787-3: /api/sync's reply carries Home's status lines", () => {
  it("healthy capture, no cooldown", async () => {
    await syncState(base - 2 * MIN);
    const r = await timer();
    expect(r).toMatchObject({ ok: true, ran: false, reason: "cron" });
    expect(r.capture).toEqual({ health: { ok: true, staleForMs: 2 * MIN, reason: null }, rpCooldownUntil: 0 });
  });

  it("a cooldown that began after the page rendered reaches the tab", async () => {
    await syncState(base - 2 * MIN);
    await appDb.setAppMeta("cooldown:recently-played", String(base + 20 * MIN));
    const r = await timer();
    expect(r.capture?.rpCooldownUntil).toBe(base + 20 * MIN);
  });

  it("capture that stopped (no successful step in 45 min) reaches the tab as stale", async () => {
    await syncState(base - 45 * MIN);
    const r = await timer();
    expect(r.capture?.health).toEqual({ ok: false, staleForMs: 45 * MIN, reason: "stale" });
  });

  it("a user who never had a successful step reads stale with no age", async () => {
    await syncState(null);
    const r = await timer();
    expect(r.capture?.health).toEqual({ ok: false, staleForMs: null, reason: "stale" });
  });
});
