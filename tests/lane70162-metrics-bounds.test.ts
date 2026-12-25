// Lane 70162 (hand mutants over src/app/api/): the bounds /api/metrics promises and no test held.
// CLAUDE.md: "413 over 16 KiB or 50 events"; src/app/api/metrics/route.ts:36-56 truncates the
// session to 64, the page to 200 and keeps only finite numbers for `value`. recordClientMetrics
// (in src/lib/db.ts) stores session, page and value as given, so the route is the only bound.
// Red on mutants M42 (the size check doubled), M44 (no session cut), M45 (`value` not checked
// finite: JSON's 1e999 parses to Infinity) and M48 (no page cut). Stubs as in
// tests/metrics-route.test.ts.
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

describe("/api/metrics bounds (lane 70162)", () => {
  beforeEach(() => {
    state.afterQueue = [];
    state.recorded = [];
  });

  it("M42: a body over 16 KiB is a 413 and records nothing", async () => {
    // 16 KiB + a little, well under twice that, made of valid events under the 50-event cap.
    const meta = "m".repeat(190);
    const events = Array.from({ length: 49 }, () => ({ page: "/home", event: "fcp", value: 1, meta, pad: "p".repeat(150) }));
    const raw = JSON.stringify({ session: "s1", u: "aaaaaaaaaaaa", events });
    expect(raw.length).toBeGreaterThan(16 * 1024);
    expect(raw.length).toBeLessThan(2 * 16 * 1024);
    const res = await post(raw);
    await flush();
    expect({ status: res.status, recorded: state.recorded.length }).toEqual({ status: 413, recorded: 0 });
  });

  it("control: a body just under 16 KiB is recorded", async () => {
    const events = Array.from({ length: 40 }, () => ({ page: "/home", event: "fcp", value: 1, meta: "m".repeat(190) }));
    const raw = JSON.stringify({ session: "s1", u: "aaaaaaaaaaaa", events });
    expect(raw.length).toBeLessThan(16 * 1024);
    expect((await post(raw)).status).toBe(204);
    await flush();
    expect(state.recorded[0]).toHaveLength(40);
  });

  it("M44 + M48: the session is cut to 64 characters and the page to 200", async () => {
    const res = await post(JSON.stringify({ session: "s".repeat(500), u: "aaaaaaaaaaaa", events: [{ page: "/" + "p".repeat(999), event: "fcp", value: 1 }] }));
    expect(res.status).toBe(204);
    await flush();
    const [row] = state.recorded[0] as { session: string; page: string }[];
    expect({ session: row.session.length, page: row.page.length }).toEqual({ session: 64, page: 200 });
  });

  it("M45: a value JSON parses to Infinity (1e999) is stored as null, as a non-number is", async () => {
    const res = await post('{"session":"s1","u":"aaaaaaaaaaaa","events":[{"page":"/home","event":"fcp","value":1e999},{"page":"/home","event":"lcp","value":-1e999}]}');
    expect(res.status).toBe(204);
    await flush();
    expect((state.recorded[0] as { value: unknown }[]).map((r) => r.value)).toEqual([null, null]);
  });
});
