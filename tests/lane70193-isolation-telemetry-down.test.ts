// Lane 70193, finding 70128-5 (from lane 70128's hand mutants over src/lib/isolation.ts): what
// the suite did not hold about reportIsolation.
//   - The telemetry write is fire-and-forget on failure (`.catch(() => {})` on recordClientMetrics):
//     a check that caught a cross-user value must still answer when the telemetry host is down,
//     and a caught cache entry must still serve the RIGHT user's data, uncached (user-cache.ts
//     "a key mistake costs a slow request instead of a leak"). Without the catch the event's
//     caller gets the telemetry error instead.
//   - The fixed log prefix (isolation.ts header: "an event goes to the log (a fixed prefix)").
// No store, no network: @/lib/db is a stub whose telemetry write rejects, next/cache is the
// faithful stub the isolation suite uses.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { A, B } from "./isolation/harness";

vi.mock("next/cache", async () => await import("./stubs/next-cache-faithful"));
vi.mock("@/lib/db", () => ({
  recordClientMetrics: vi.fn(async () => {
    throw new Error("telemetry host down");
  }),
}));
const { __cache } = await import("./stubs/next-cache-faithful");
const { userCache } = await import("@/lib/user-cache");
const { reportIsolation } = await import("@/lib/isolation");

const data: Record<string, string> = { [A]: "A-only-history", [B]: "B-only-history" };
let logged: string[];

beforeEach(() => {
  __cache.clear();
  logged = [];
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    logged.push(a.map(String).join(" "));
  });
});

describe("reportIsolation with the telemetry host down, lane 70193 (70128-5)", () => {
  it("resolves when the telemetry write fails (the catch)", async () => {
    await expect(reportIsolation("cache-stamp", "ownerownerow")).resolves.toBeUndefined();
  });

  it("a forged cache entry still serves B's own data when telemetry is down", async () => {
    const read = userCache("history-telemetry-down", async (uid) => data[uid], ["s"], { revalidate: 60 });
    await read(B, "e1");
    const [bKey] = __cache.keys();
    __cache.forge(bKey, { o: A, v: "A-only-history" });
    await expect(read(B, "e1")).resolves.toBe("B-only-history");
  });

  it("logs the event under the fixed prefix with its code, no uid (the log line; lane 71551)", async () => {
    await reportIsolation("token-owner", "ownerownerow");
    expect(logged).toContain("[isolation] token-owner");
  });
});
