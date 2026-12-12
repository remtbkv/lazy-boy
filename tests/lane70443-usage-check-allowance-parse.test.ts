// Lane 70443 (hand mutants over the budget mode and two small routes): /api/cron/usage-check
// reads `?allowance=` as `Number(...) || undefined` (src/app/api/cron/usage-check/route.ts:12), so
// a missing value, 0 and a non-number all reach runUsageCheck as undefined and the check runs at
// its own default pace multiplier (usage-check.ts DEFAULT_ALLOWANCE, 1.5). No test held the
// missing case: `?? undefined` (mutant C3) hands the check 0 on every plain call, and
// `|| 1` (mutant C7) a stricter pace. A breach (usage-check.ts's `frac >= Math.min(line *
// allowance, ABSOLUTE_CEILING)`) turns this route's ordinary 200 into a 500 for any caller: at
// 0 on every plain call, at 1 only while usage runs from 1× the even pace up to the lower of
// 1.5× it and the 90% ceiling. Either 500 brings an e-mail from the cron-job.org job if it
// still exists (docs/READ_QUOTA.md:
// 148-152). /api/cron/daily calls runUsageCheck() directly and is unaffected. runUsageCheck is stubbed (it reaches Turso's API), as lane 70162 does.
import { beforeEach, describe, expect, it, vi } from "vitest";

const u = vi.hoisted(() => {
  process.env.CRON_SECRET = "s3cret";
  return { calls: [] as (number | undefined)[] };
});
vi.mock("@/lib/usage-check", () => ({
  runUsageCheck: async (allowance?: number) => {
    u.calls.push(allowance);
    return { status: 200, body: { ok: true } };
  },
}));

const { GET } = await import("@/app/api/cron/usage-check/route");
const call = (query = "") =>
  GET(new Request(`https://lazy-boy.example/api/cron/usage-check${query}`, { headers: { authorization: "Bearer s3cret" } }));

describe("/api/cron/usage-check's ?allowance= parse (lane 70443, C3 C7)", () => {
  beforeEach(() => {
    u.calls = [];
  });

  it("no ?allowance= runs the check at its own default", async () => {
    expect((await call()).status).toBe(200);
    expect(u.calls).toEqual([undefined]);
  });

  it("an empty value, 0 and a non-number fall back to the default too", async () => {
    for (const q of ["?allowance=", "?allowance=0", "?allowance=abc"]) {
      expect((await call(q)).status).toBe(200);
    }
    expect(u.calls).toEqual([undefined, undefined, undefined]);
  });

  it("control: a number overrides it", async () => {
    await call("?allowance=2.5");
    expect(u.calls).toEqual([2.5]);
  });
});
