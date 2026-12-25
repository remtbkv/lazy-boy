// Lane 70754 (hand mutants of /api/metrics after e6a27e61), finding 70754-1: the accepted side of
// the UTF-8 byte cap is pinned with ASCII bodies only (lane70631-metrics-route-pins.test.ts, MT2),
// where bytes and code units agree, so a count that matches on ASCII and over-counts non-ASCII
// passes every test: route.ts:30 counting `raw.normalize("NFD")` (mutant U2) refuses a 16,384-byte
// body holding a precomposed "é" (2 bytes, 3 once decomposed). CLAUDE.md: "413 over 16 KiB or 50
// events", so a body of exactly 16 KiB in UTF-8 is recorded whatever its characters. One row per
// width: 2, 3 and 4 bytes a character. Stubs as in tests/lane70631-metrics-route-pins.test.ts.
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
const bytes = (s: string) => new TextEncoder().encode(s).length;

describe("/api/metrics accepts a non-ASCII body of exactly 16 KiB (lane 70754)", () => {
  beforeEach(() => {
    state.afterQueue = [];
    state.recorded = [];
  });

  it.each([
    ["2-byte", "é"],
    ["3-byte", "€"],
    ["4-byte", "\u{1F600}"],
  ])("70754-1 (%s): a body of exactly 16,384 UTF-8 bytes is answered 204 and recorded", async (_label, pad) => {
    const head = JSON.stringify({ session: "s1", u: "aaaaaaaaaaaa", events: [{ page: "/home", event: "fcp", value: 1, meta: "" }] });
    const room = 16 * 1024 - bytes(head);
    const per = bytes(pad);
    const raw = head.replace('"meta":""', `"meta":"${pad.repeat(Math.floor(room / per)) + "m".repeat(room % per)}"`);
    expect(bytes(raw)).toBe(16 * 1024);
    expect(raw.length).toBeLessThan(16 * 1024);
    const res = await post(raw);
    await flush();
    expect({ status: res.status, rows: (state.recorded[0] ?? []).length }).toEqual({ status: 204, rows: 1 });
  });
});
