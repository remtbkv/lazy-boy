// Lane 70162 (hand mutants over src/app/api/): /api/cron/store-bench reports whether the call
// landed on a cold instance (`cold`, the module's `warm` flag, src/app/api/cron/store-bench/route.ts:9-16)
// and answers `cache-control: no-store` (:27), so the timings STORE_MIGRATION R1 reads are never
// a cached copy. Red on mutant M38 (`warm = true` dropped: every call says cold) and M39 (the
// no-store header dropped). The store is stubbed the way tests/cron-routes.test.ts stubs it.
import { describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.CRON_SECRET = "s3cret";
});
// Lane 71710 (converge): production reaches the owner's store through the admin row (adminStore).
vi.mock("@/lib/identity-read", () => ({
  adminStore: async () => ({
    benchStore: async (store: string) => ({ store, host: "file", probes: {} }),
  }),
}));

const bench = await import("@/app/api/cron/store-bench/route");
const call = () =>
  bench.GET(new Request("https://lazy-boy.example/api/cron/store-bench", { headers: { authorization: "Bearer s3cret" } }));

describe("/api/cron/store-bench (lane 70162, M38 M39)", () => {
  it("the first call on an instance is cold, the next is warm, and both answer no-store", async () => {
    const first = await call();
    const second = await call();
    expect({
      cold: [(await first.json()).cold, (await second.json()).cold],
      cacheControl: [first.headers.get("cache-control"), second.headers.get("cache-control")],
    }).toEqual({ cold: [true, false], cacheControl: ["no-store", "no-store"] });
  });

  // Control (lane 70316): the secret check still answers 401 before any bench; green on M38 and M39.
  it("a call without the secret is 401 and runs no bench", async () => {
    const res = await bench.GET(new Request("https://lazy-boy.example/api/cron/store-bench"));
    expect({ status: res.status, body: await res.json() }).toEqual({
      status: 401,
      body: { ok: false, error: "forbidden" },
    });
  });
});
