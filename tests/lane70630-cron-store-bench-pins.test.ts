// Lane 70630 (hand mutants over the cron routes): /api/cron/store-bench's promises no test held,
// after lane 70162's (tests/lane70162-store-bench-cold-and-no-store.test.ts). Green at HEAD, red on
// one mutant of src/app/api/cron/store-bench/route.ts:
//   B01  OWNER_UID unset answers 503 "no owner" (GOTCHAS.md "`OWNER_UID` unset ... the bench
//        answer 503 "no owner"");
//   B02  the reply carries VERCEL_REGION (STORE_MIGRATION.md §6.5 step 5 "plus `VERCEL_REGION`,
//        the store hostname ... and whether the instance was cold");
//   B03  `?store=` (empty) is refused 400 like any other store name, and runs no bench.
// The store is stubbed the way tests/cron-routes.test.ts stubs it.
import { beforeEach, describe, expect, it, vi } from "vitest";

const spy = vi.hoisted(() => {
  process.env.CRON_SECRET = "s3cret";
  return { benches: [] as string[] };
});
vi.mock("@/lib/db", () => ({
  forUser: () => ({
    benchStore: async (store: string) => {
      spy.benches.push(store);
      return { store, host: "file", probes: {} };
    },
  }),
}));

const bench = await import("@/app/api/cron/store-bench/route");
const call = (q = "") =>
  bench.GET(new Request(`https://lazy-boy.example/api/cron/store-bench${q}`, { headers: { authorization: "Bearer s3cret" } }));

describe("/api/cron/store-bench, the promises no test held (lane 70630)", () => {
  beforeEach(() => {
    spy.benches.length = 0;
  });

  it("B01: with no owner configured it answers 503 \"no owner\" and runs no bench", async () => {
    const owner = process.env.OWNER_UID;
    delete process.env.OWNER_UID;
    try {
      const res = await call();
      expect({ status: res.status, body: await res.json(), benches: spy.benches }).toEqual({
        status: 503,
        body: { ok: false, error: "no owner" },
        benches: [],
      });
    } finally {
      process.env.OWNER_UID = owner;
    }
  });

  it("B02: the reply names the function's region", async () => {
    const region = process.env.VERCEL_REGION;
    process.env.VERCEL_REGION = "iad1";
    try {
      expect((await (await call()).json()).region).toBe("iad1");
    } finally {
      if (region === undefined) delete process.env.VERCEL_REGION;
      else process.env.VERCEL_REGION = region;
    }
  });

  it("B03: an empty ?store= is refused 400 and runs no bench", async () => {
    const res = await call("?store=");
    expect({ status: res.status, benches: spy.benches }).toEqual({ status: 400, benches: [] });
  });

  it("control: ?store=telemetry benches the telemetry store", async () => {
    expect((await call("?store=telemetry")).status).toBe(200);
    expect(spy.benches).toEqual(["telemetry"]);
  });
});
