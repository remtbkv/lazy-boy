// Lane 71797, design c unit 2: the worker's side of the lease (ops/zenbook-tick/lease-client.ts)
// and the store fetch's bearer hook (src/lib/store-fetch.ts setStoreAuth). Known answers: a tick's
// concurrent token reads share one lease; a token is reused until 60 s before its expiry and
// leased again after; each refusal reaches the step as Vercel's own failure would (no-token null,
// invalid-grant the terminal RefreshError, decrypt a DecryptError); a reply naming B is never
// taken for A; a refused secret drops everything held; the store token is renewed 15 minutes
// before its end; the store fetch sends the hook's current bearer on every attempt.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mintUid, type Uid } from "@/lib/identity";
import { makeStoreFetch, setStoreAuth } from "@/lib/store-fetch";
import { RefreshError } from "@/lib/token-core";
import { DecryptError } from "@/lib/token-crypto";
import { LeaseClient, LeaseError } from "../ops/zenbook-tick/lease-client";

const A: Uid = mintUid("aaaaaaaaaaaa");
const B: Uid = mintUid("bbbbbbbbbbbb");
const C: Uid = mintUid("cccccccccccc");
const D: Uid = mintUid("dddddddddddd");
const E: Uid = mintUid("eeeeeeeeeeee");

type Asked = { store?: boolean; uids: string[] };

function vercel(answer: (b: Asked, n: number) => { status?: number; body?: unknown; date?: string }) {
  const asked: Asked[] = [];
  const auths: (string | null)[] = [];
  const f = vi.fn(async (_url: string, init?: RequestInit) => {
    const b = JSON.parse(String(init?.body)) as Asked;
    asked.push(b);
    auths.push(new Headers(init?.headers).get("authorization"));
    const a = answer(b, asked.length);
    return new Response(JSON.stringify(a.body ?? {}), { status: a.status ?? 200, headers: { date: a.date ?? new Date().toUTCString() } });
  });
  return { asked, auths, fetch: f };
}

const nowS = () => Math.floor(Date.now() / 1000);
const ok = (b: Asked, life = 3600) => ({
  body: { ok: true, at: Date.now(), tokens: b.uids.map((uid) => ({ uid, accessToken: `at-${uid}`, expiresAt: nowS() + life })), refused: [] },
});

afterEach(() => {
  setStoreAuth(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("access tokens", () => {
  it("a tick's concurrent reads share one lease, sent with the secret", async () => {
    const v = vercel((b) => ok(b));
    const c = new LeaseClient({ url: "https://v.example/api/cron/lease", secret: "s".repeat(32), fetch: v.fetch });
    const [a, b] = await Promise.all([c.tokenFor(A), c.tokenFor(B)]);
    expect(a?.accessToken).toBe(`at-${A}`);
    expect(b?.accessToken).toBe(`at-${B}`);
    expect(v.asked).toEqual([{ uids: [A, B] }]);
    expect(v.auths).toEqual([`Bearer ${"s".repeat(32)}`]);
    expect(a?.refreshToken).toBe("");
  });

  it("reuses a token until 60 s before its expiry, then leases again", async () => {
    let life = 3600;
    const v = vercel((b) => ok(b, life));
    let t = Date.now();
    const c = new LeaseClient({ url: "https://v.example/l", secret: "s".repeat(32), fetch: v.fetch, now: () => t });
    await c.tokenFor(A);
    t += 3_000_000; // 3,000 s on: 600 s left
    await c.tokenFor(A);
    expect(v.asked.length).toBe(1);
    t += 545_000; // 55 s left
    life = 7200;
    await c.tokenFor(A);
    expect(v.asked.length).toBe(2);
    expect(c.expiringWithin(3 * 60_000)).toEqual([]);
  });

  it("codes each refusal as the step codes Vercel's failure", async () => {
    const v = vercel(() => ({
      body: {
        ok: true,
        at: 0,
        tokens: [],
        refused: [
          { uid: A, code: "no-token" },
          { uid: B, code: "invalid-grant" },
          { uid: C, code: "decrypt" },
          { uid: D, code: "not-leasable" },
        ],
      },
    }));
    const c = new LeaseClient({ url: "https://v.example/l", secret: "s".repeat(32), fetch: v.fetch });
    const [a, b, cc, d] = await Promise.allSettled([c.tokenFor(A), c.tokenFor(B), c.tokenFor(C), c.tokenFor(D)]);
    expect(a).toEqual({ status: "fulfilled", value: null });
    expect(b.status === "rejected" && b.reason instanceof RefreshError && b.reason.terminal).toBe(true);
    expect(cc.status === "rejected" && cc.reason instanceof DecryptError).toBe(true);
    expect(d.status === "rejected" && !(d.reason instanceof RefreshError) && /not-leasable/.test(String(d.reason))).toBe(true);
  });

  it("an entry naming B is never taken for A, and B's token is not kept", async () => {
    const v = vercel(() => ({ body: { ok: true, at: 0, tokens: [{ uid: B, accessToken: `at-${B}`, expiresAt: nowS() + 3600 }], refused: [] } }));
    const c = new LeaseClient({ url: "https://v.example/l", secret: "s".repeat(32), fetch: v.fetch });
    await expect(c.tokenFor(A)).rejects.toThrow(/no answer/);
    // B was never asked for: nothing of B's is held, so B's own read leases again.
    v.fetch.mockClear();
    await c.tokenFor(B).catch(() => {});
    expect(v.fetch).toHaveBeenCalledTimes(1);
  });

  it("a lease with no answer rejects every waiting step with a LeaseError and dates the failure", async () => {
    const f = vi.fn(async () => Promise.reject(new TypeError("fetch failed")));
    const c = new LeaseClient({ url: "https://v.example/l", secret: "s".repeat(32), fetch: f });
    const r = await Promise.allSettled([c.tokenFor(A), c.tokenFor(E)]);
    expect(r.every((x) => x.status === "rejected" && x.reason instanceof LeaseError && x.reason.status === null)).toBe(true);
    expect(c.lastFailAt).toBeGreaterThan(0);
    expect(c.lastFailStatus).toBeNull();
  });
});

describe("the store token", () => {
  it("leases it, measures the clock from Vercel's Date header, and renews it 15 minutes before its end", async () => {
    let t = Date.parse("2026-12-19T08:00:00Z");
    const v = vercel((b) => ({
      date: new Date(t + 3_000).toUTCString(),
      body: { ...ok(b).body, store: b.store ? { token: `store-${v.asked.length}`, expiresAt: t + 7_200_000, telemetryToken: "tele" } : undefined },
    }));
    const c = new LeaseClient({ url: "https://v.example/l", secret: "s".repeat(32), fetch: v.fetch, now: () => t });
    await c.ensureStore();
    expect(c.storeToken()).toBe("store-1");
    expect(c.telemetryToken()).toBe("tele");
    expect(c.skewMs).toBe(3_000);
    t += 100 * 60_000;
    await c.ensureStore();
    expect(v.asked.length).toBe(1);
    t += 6 * 60_000; // 14 minutes left
    await c.ensureStore();
    expect(c.storeToken()).toBe("store-2");
    t += 2 * 3_600_000; // past its end
    expect(c.storeToken()).toBeNull();
  });

  it("a refused secret (401) drops everything held", async () => {
    let refuse = false;
    const v = vercel((b) => (refuse ? { status: 401, body: { ok: false } } : { body: { ...ok(b).body, store: { token: "st", expiresAt: Date.now() + 7_200_000, telemetryToken: null } } }));
    const c = new LeaseClient({ url: "https://v.example/l", secret: "s".repeat(32), fetch: v.fetch, storeMarginMs: 3 * 3_600_000 });
    await c.ensureStore();
    expect(c.storeToken()).toBe("st");
    refuse = true;
    await expect(c.ensureStore()).rejects.toMatchObject({ status: 401 });
    expect(c.storeToken()).toBeNull();
    expect(c.lastFailStatus).toBe(401);
  });
});

describe("the store fetch's bearer hook", () => {
  it("sends the hook's current bearer on every attempt, and nothing changes without a hook", async () => {
    const seen: (string | null)[] = [];
    let n = 0;
    const inner = vi.fn(async (_u: RequestInfo | URL, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get("authorization"));
      return new Response("x", { status: ++n === 1 ? 503 : 200 });
    });
    const f = makeStoreFetch(inner, { attempts: 3, attemptTimeoutMs: 1_000 });
    let token = "one";
    setStoreAuth(() => {
      const t = token;
      token = "two";
      return t;
    });
    await f("https://db.turso.io/v2/pipeline", { method: "POST", body: "{}", headers: { authorization: "Bearer static" } });
    expect(seen).toEqual(["Bearer one", "Bearer two"]);
    setStoreAuth(null);
    seen.length = 0;
    n = 1;
    await f("https://db.turso.io/v2/pipeline", { method: "POST", body: "{}", headers: { authorization: "Bearer static" } });
    expect(seen).toEqual(["Bearer static"]);
  });
});
