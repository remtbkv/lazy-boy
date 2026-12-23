// Lane 70192 (findings 70128-1 and 70128-2): the ladder's shape tests/store-fetch.test.ts
// leaves open. That file sends 503 and 500 but no other gateway status and never measures the
// pause between attempts, so dropping 502 or 504 from the retry set, or the "short pause"
// (store-fetch.ts: "retries twice with a short pause ... adds ~750ms"), passed the suite.
// No network: doFetch is a stub. The pause rows fake setTimeout only, so they add no wall time
// and the per-attempt AbortSignal.timeout keeps its real clock.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeStoreFetch } from "@/lib/store-fetch";

/** What hrana hands the fetch: a Request whose body is a one-shot stream. */
const hranaRequest = (body = '{"requests":[]}') =>
  new Request("https://store.example/v2/pipeline", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });

const ok = () => new Response("{}", { status: 200 });

describe("makeStoreFetch, lane 70192", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // Mutants S13 (drop 504) and S14 (drop 502): "Gateway-class failures (502/503/504) come from
  // the funnel edge ... a retry is safe even for writes" (store-fetch.ts).
  for (const status of [502, 504]) {
    it(`retries a ${status} from the funnel edge like a 503`, async () => {
      let calls = 0;
      const f = makeStoreFetch(async () => {
        calls++;
        return calls === 1 ? new Response("", { status }) : ok();
      });
      expect((await f(hranaRequest())).status).toBe(200);
      expect(calls).toBe(2);
    });
  }

  // Control: a 500 is sqld itself and may have executed, so it returns at once.
  it("answers a 500 at once, without a retry", async () => {
    let calls = 0;
    const f = makeStoreFetch(async () => {
      calls++;
      return new Response("", { status: calls === 1 ? 500 : 200 });
    });
    expect((await f(hranaRequest())).status).toBe(500);
    expect(calls).toBe(1);
  });

  // Mutants S16 (gateway pause 0), S19 (gateway pause unawaited), S18 (rejected-path pause
  // unawaited) and S21 (rejected-path pause a flat 250 ms): the pause before attempt n+1 is
  // 250 * (n + 1), so attempt 2 goes at 250 ms and attempt 3 at 750 ms.
  const ladder = async (fail: () => Promise<Response>) => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    let calls = 0;
    const f = makeStoreFetch(async () => {
      calls++;
      if (calls < 3) return fail();
      return ok();
    });
    const pending = f(hranaRequest());
    pending.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(249);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(499);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(3);
    expect((await pending).status).toBe(200);
  };

  it("pauses 250 ms, then 500 ms, between rejected attempts", async () => {
    await ladder(async () => {
      throw new TypeError("fetch failed");
    });
  });

  it("pauses 250 ms, then 500 ms, between gateway answers", async () => {
    await ladder(async () => new Response("", { status: 503 }));
  });
});
