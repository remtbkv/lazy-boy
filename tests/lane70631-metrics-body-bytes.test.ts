// Lane 70631 (hand mutants over the request routes), finding 70631-1: /api/metrics measures its
// 16 KiB cap in UTF-16 code units, not bytes. CLAUDE.md: "413 over 16 KiB or 50 events";
// src/app/api/metrics/route.ts:21 names the cap MAX_BODY_BYTES = 16 * 1024 and :30 compares it to
// `raw.length` (the string's length in code units), so a body of non-ASCII text up to 3 bytes per
// code unit is accepted at up to 48 KiB. Red at HEAD (204, recorded); the cap measured in bytes
// (new TextEncoder().encode(raw).length, or the Content-Length) passes. Stubs as in
// tests/lane70162-metrics-bounds.test.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  afterQueue: [] as (() => unknown)[],
  recorded: [] as unknown[][],
}));

vi.mock("@/lib/auth", () => ({
  auth: async () => ({ user: {}, uid: "aaaaaaaaaaaa", admin: true }),
}));
vi.mock("@/lib/db", () => ({
  recordClientMetrics: async (rows: unknown[]) => {
    state.recorded.push(rows);
  },
}));
vi.mock("next/server", () => ({
  after: (task: () => unknown) => {
    state.afterQueue.push(task);
  },
}));

const { POST } = await import("@/app/api/metrics/route");

const post = (raw: string) => POST(new Request("http://127.0.0.1:3000/api/metrics", { method: "POST", body: raw }));
const flush = async () => {
  for (const t of state.afterQueue.splice(0)) await t();
};

describe("/api/metrics 16 KiB cap is in bytes (lane 70631)", () => {
  beforeEach(() => {
    state.afterQueue = [];
    state.recorded = [];
  });

  it("70631-1: a body over 16 KiB in UTF-8 but under 16,384 code units is a 413 and records nothing", async () => {
    // 40 events, each meta 190 euro signs (3 bytes each in UTF-8): about 9,700 code units, 24,900 bytes.
    const events = Array.from({ length: 40 }, () => ({ page: "/home", event: "fcp", value: 1, meta: "€".repeat(190) }));
    const raw = JSON.stringify({ session: "s1", u: "aaaaaaaaaaaa", events });
    expect(raw.length).toBeLessThan(16 * 1024);
    expect(new TextEncoder().encode(raw).length).toBeGreaterThan(16 * 1024);
    const res = await post(raw);
    await flush();
    expect({ status: res.status, recorded: state.recorded.length }).toEqual({ status: 413, recorded: 0 });
  });

  it("control: the same events in ASCII, under 16 KiB in bytes, are recorded", async () => {
    const events = Array.from({ length: 40 }, () => ({ page: "/home", event: "fcp", value: 1, meta: "m".repeat(190) }));
    const raw = JSON.stringify({ session: "s1", u: "aaaaaaaaaaaa", events });
    expect(new TextEncoder().encode(raw).length).toBeLessThan(16 * 1024);
    expect((await post(raw)).status).toBe(204);
    await flush();
    expect(state.recorded[0]).toHaveLength(40);
  });
});
