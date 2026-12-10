// Lane 70162 (hand mutants over src/app/api/): /api/cron/usage-check is the Turso quota guard's
// HTTP face, "500 on a breach or a residual alarm, so an external caller with failure
// notifications turns it into an e-mail" (src/app/api/cron/usage-check/route.ts:4-6), behind the
// CRON_SECRET check, with `?allowance=` overriding the pace multiplier. No test called the route:
// red on mutant M40 (the check's status dropped: a breach answers 200) and M41 (the secret check
// skipped when the URL carries `allowance`). runUsageCheck is stubbed; it reaches Turso's API.
import { beforeEach, describe, expect, it, vi } from "vitest";

const u = vi.hoisted(() => {
  process.env.CRON_SECRET = "s3cret";
  return { calls: [] as (number | undefined)[], answer: { status: 200, body: { ok: true } as Record<string, unknown> } };
});
vi.mock("@/lib/usage-check", () => ({
  runUsageCheck: async (allowance?: number) => {
    u.calls.push(allowance);
    return u.answer;
  },
}));

const { GET } = await import("@/app/api/cron/usage-check/route");
const call = (query = "", authorization?: string) =>
  GET(new Request(`https://lazy-boy.example/api/cron/usage-check${query}`, { headers: authorization ? { authorization } : {} }));

describe("/api/cron/usage-check (lane 70162, M40 M41)", () => {
  beforeEach(() => {
    u.calls = [];
    u.answer = { status: 200, body: { ok: true } };
  });

  it("M40: a breach answers the check's 500 with its body", async () => {
    u.answer = { status: 500, body: { ok: false, breached: ["rows_read"] } };
    const res = await call("", "Bearer s3cret");
    expect({ status: res.status, body: await res.json() }).toEqual({ status: 500, body: { ok: false, breached: ["rows_read"] } });
  });

  it("M41: ?allowance= without the secret is a 401 and runs no check", async () => {
    for (const h of [undefined, "Bearer wrong"]) {
      expect((await call("?allowance=0.01", h)).status).toBe(401);
    }
    expect(u.calls).toEqual([]);
  });

  it("control: with the secret, ?allowance= reaches the check as a number", async () => {
    expect((await call("?allowance=0.01", "Bearer s3cret")).status).toBe(200);
    expect(u.calls).toEqual([0.01]);
  });
});
