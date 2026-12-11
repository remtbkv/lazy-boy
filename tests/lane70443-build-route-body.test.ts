// Lane 70443 (hand mutants over the budget mode and two small routes): /api/build's body is the
// one reading a pinned tab trusts over the now-playing beacon (src/app/api/build/route.ts:1, "the
// one signal a pinned tab can't fake"); the provider reads `build` from it
// (components/now-playing-context.tsx, probeCurrentBuild) and build-skew.ts ignores a reading
// without one. Tests read the route's status and Cache-Control only (lane 70162, M75), so a
// renamed key (mutant D2) or another env var (D3) passed every test, and a stale tab would
// never get the authoritative reload signal.
import { afterEach, describe, expect, it } from "vitest";

const saved = process.env.NEXT_PUBLIC_BUILD_ID;
afterEach(() => {
  if (saved === undefined) delete process.env.NEXT_PUBLIC_BUILD_ID;
  else process.env.NEXT_PUBLIC_BUILD_ID = saved;
});

describe("/api/build's body (lane 70443, D2 D3)", () => {
  it("answers { build } with this deployment's NEXT_PUBLIC_BUILD_ID", async () => {
    process.env.NEXT_PUBLIC_BUILD_ID = "sha-70443";
    const { GET } = await import("@/app/api/build/route");
    const res = GET();
    expect({ status: res.status, body: await res.json() }).toEqual({ status: 200, body: { build: "sha-70443" } });
  });
});
