// Lane 71072, finding 71017-2 (lane 71017's describe "71017-2", seed 20261216 shrunk to the first
// case; seeds 71017 and 3735928559 shrink to the CRON_SECRET_EXT twin). cron-auth.ts promises
// "`Authorization: Bearer $CRON_SECRET`". A lone surrogate in the header string and U+FFFD in the
// secret are distinct strings with the same UTF-8 bytes (Buffer.from writes EF BF BD for both), so a
// UTF-8 safeEqual called them equal; safeEqual compares UTF-16LE code units, which keep them apart.
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/budget/request-meter", () => ({ meterRequest: () => {}, meterStart: () => 0 }));
const { cronCaller } = await import("@/lib/cron-auth");

afterEach(() => {
  vi.unstubAllEnvs();
});

const req = (authorization: string) =>
  new Request("https://lazy-boy.example/api/cron/daily", { headers: { authorization } });

describe("71017-2: distinct strings with one UTF-8 encoding", () => {
  it("cronCaller refuses a header that differs from Bearer $CRON_SECRET", () => {
    vi.stubEnv("CRON_SECRET", "\uFFFD");
    vi.stubEnv("CRON_SECRET_EXT", "");
    expect("Bearer \uDC00").not.toBe(`Bearer ${process.env.CRON_SECRET}`);
    expect(cronCaller("Bearer \uDC00")).toBe(null);
    expect(cronCaller("Bearer \uFFFD")).toBe("zenbook");
  });
  it("cronCaller refuses it for CRON_SECRET_EXT too", () => {
    vi.stubEnv("CRON_SECRET", "");
    vi.stubEnv("CRON_SECRET_EXT", "\uFFFD");
    expect(cronCaller("Bearer \uD800")).toBe(null);
    expect(cronCaller("Bearer \uFFFD")).toBe("ext");
  });
  // Reachability: every caller passes req.headers.get("authorization"), and a Request refuses a
  // header value with a character above 0xFF, so no route can see this header.
  it("no Request can carry the header (every caller reads it from one)", () => {
    expect(() => req("Bearer \uDC00")).toThrow(TypeError);
  });
});
