// Lane 71246, finding 71246-1. CLAUDE.md: /api/metrics answers "413 over 16 KiB or 50 events", and
// e6a27e61 made route.ts:30 count the raw body's UTF-8 bytes. Every over-cap test so far grows the
// meta, so a cap that counts less than the raw body (mutant m7: `encode(raw.trim())`, or a measure
// of the parsed-and-restringified body) passes them all. JSON allows whitespace around a value, so
// a 16,385-byte body whose last byte is a newline is over 16 KiB and must be refused.
// Stubs as in tests/lane70631-metrics-route-pins.test.ts.
// Landed by lane 71287 for finding 71246-1.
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

describe("/api/metrics counts the raw body (lane 71246)", () => {
  beforeEach(() => {
    state.afterQueue = [];
    state.recorded = [];
  });

  it.each([
    ["a trailing newline", "", "\n"],
    ["a leading space", " ", ""],
  ])("71246-1: a 16,385-byte body whose extra byte is %s is refused with 413 and nothing recorded", async (_label, lead, tail) => {
    const head = JSON.stringify({ session: "s1", u: "aaaaaaaaaaaa", events: [{ page: "/home", event: "fcp", value: 1, meta: "" }] });
    // 16,384 bytes of JSON, then one byte of whitespace JSON.parse accepts.
    const json = head.replace('"meta":""', `"meta":"${"m".repeat(16 * 1024 - head.length)}"`);
    const raw = lead + json + tail;
    expect(new TextEncoder().encode(raw).length).toBe(16 * 1024 + 1);
    const res = await post(raw);
    await flush();
    expect({ status: res.status, recorded: state.recorded }).toEqual({ status: 413, recorded: [] });
  });
});
