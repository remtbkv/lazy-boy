// Lane 70929, finding 70929-1: a signal carried by a Request input never reaches doFetch.
// At bb3f795a^, store-fetch.ts:57 promises "Caller-supplied signals win.", but :64 reads only `init?.signal`, so a
// caller that hands the store fetch `new Request(url, { signal })` (the FetchLike signature takes
// RequestInfo) gets a 15 s AbortSignal.timeout instead, and aborting its controller stops nothing.
// Shrunk from the seeded simulation (tests/sim-70929.test.ts, property signal-request): seeds
// 70929, 20261215 and 8128 each fail 2000 of 2000 cases and all shrink to this one: one attempt,
// GET, no headers, answered 200. No network: doFetch is a stub.
import { describe, expect, it } from "vitest";
import { makeStoreFetch } from "@/lib/store-fetch";

describe("makeStoreFetch, lane 70929", () => {
  it("lets a signal carried by a Request input abort the attempt", async () => {
    const seen: (AbortSignal | null | undefined)[] = [];
    const f = makeStoreFetch(
      async (_input, init) => {
        seen.push(init?.signal);
        return new Response(null, { status: 200 });
      },
      { attempts: 1 },
    );
    const caller = new AbortController();
    const res = await f(new Request("https://store.example/v1/pipeline", { method: "GET", signal: caller.signal }));
    expect(res.status).toBe(200);
    caller.abort(new Error("caller abort"));
    expect(seen).toHaveLength(1);
    expect(seen[0]?.aborted).toBe(true);
  });
});
