// Lane 70833 (next.config.ts against the docs), finding 70833-1: next.config.ts sets the app's
// only security headers, which docs/SECURITY.md lists under "Already in place" ("Baseline security
// headers in next.config.ts (X-Content-Type-Options, X-Frame-Options: DENY, Referrer-Policy,
// Permissions-Policy, HSTS)"), and mints NEXT_PUBLIC_BUILD_ID, which the stale-tab reload compares
// (docs/GOTCHAS.md "Deployment skew + stale tabs": "Vercel's commit sha; a timestamp locally").
// No test read next.config.ts, so a dropped header, a weaker value, a narrowed `source` or a
// swapped id precedence passed every test. The config is a plain object: import it, call
// headers(), and re-import under a stubbed VERCEL_GIT_COMMIT_SHA (vi.resetModules) for the id.
import { afterEach, describe, expect, it, vi } from "vitest";

async function loadConfig() {
  vi.resetModules();
  return (await import("../next.config")).default;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("next.config.ts security headers (lane 70833)", () => {
  it("sends the five baseline headers, with these values, on every path and nowhere narrower", async () => {
    const config = await loadConfig();
    const rules = await config.headers!();
    // One rule, on "/:path*", with no has/missing condition to narrow it.
    expect(rules.map((r) => Object.keys(r).sort())).toEqual([["headers", "source"]]);
    expect(rules[0].source).toBe("/:path*");
    const sent = rules[0].headers;
    expect(sent).toHaveLength(5);
    expect(Object.fromEntries(sent.map((h) => [h.key, h.value]))).toEqual({
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=(), browsing-topics=()",
      "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
    });
  });
});

describe("next.config.ts NEXT_PUBLIC_BUILD_ID (lane 70833)", () => {
  it("is Vercel's commit sha when VERCEL_GIT_COMMIT_SHA is set", async () => {
    vi.stubEnv("VERCEL_GIT_COMMIT_SHA", "0123abcd70833");
    const config = await loadConfig();
    expect(config.env).toEqual({ NEXT_PUBLIC_BUILD_ID: "0123abcd70833" });
  });

  it("is local-<Date.now() in base 36> when the sha is unset or empty, minted per evaluation", async () => {
    const now = vi.spyOn(Date, "now");
    vi.stubEnv("VERCEL_GIT_COMMIT_SHA", undefined);
    now.mockReturnValue(1_765_000_000_000);
    const first = (await loadConfig()).env!.NEXT_PUBLIC_BUILD_ID;
    // An empty sha is not an id: "" would read as "no beacon" (now-playing-context.tsx
    // checkSkew, `if (!serverBuild) return`), so no tab would ever reload.
    vi.stubEnv("VERCEL_GIT_COMMIT_SHA", "");
    now.mockReturnValue(1_765_000_060_000);
    const second = (await loadConfig()).env!.NEXT_PUBLIC_BUILD_ID;
    expect([first, second]).toEqual([
      `local-${(1_765_000_000_000).toString(36)}`,
      `local-${(1_765_000_060_000).toString(36)}`,
    ]);
    expect(first).not.toBe(second);
  });
});

describe("next.config.ts router cache and dev/runtime keys (lane 70833)", () => {
  it("holds dynamic payloads 30 s and static 180 s, allows both dev hosts, externalizes libSQL", async () => {
    const config = await loadConfig();
    expect(config.experimental?.staleTimes).toEqual({ dynamic: 30, static: 180 });
    expect(config.allowedDevOrigins).toEqual(["127.0.0.1", "localhost"]);
    expect(config.serverExternalPackages).toEqual(["@libsql/client", "libsql"]);
  });
});
