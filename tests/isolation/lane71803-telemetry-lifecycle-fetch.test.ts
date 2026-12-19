// Lane 71803, finding 71802-11: the deletion job's telemetry calls (telemetry-lifecycle.ts) rode the core store's
// 3 x 15 s ladder, where every other telemetry write gets one attempt of 4 s (db.ts). Against a down telemetry
// host a Disconnect waited on three attempts and the daily run spent them on each kept `deleted` row.
import { afterEach, expect, it, vi } from "vitest";
import { appendLifecycle, deleteUserTelemetry } from "@/lib/telemetry-lifecycle";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function downHost() {
  const calls: { signal?: AbortSignal | null }[] = [];
  vi.stubEnv("TELEMETRY_DATABASE_URL", "http://telemetry.invalid");
  vi.stubEnv("TELEMETRY_AUTH_TOKEN", "t");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_u: unknown, init?: RequestInit) => {
      calls.push({ signal: init?.signal });
      throw new TypeError("fetch failed");
    }),
  );
  return calls;
}

it("the telemetry deletion makes one attempt against a down telemetry store", async () => {
  const calls = downHost();
  await expect(deleteUserTelemetry("aaaaaaaaaaaa")).rejects.toThrow();
  expect(calls.length).toBe(1);
});

it("the lifecycle append makes one attempt against a down telemetry store", async () => {
  const calls = downHost();
  await expect(appendLifecycle({ at: 1, uid: "aaaaaaaaaaaa", action: "deleted", by: "self" })).rejects.toThrow();
  expect(calls.length).toBe(1);
});
