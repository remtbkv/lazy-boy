// Lane 70631 (hand mutants over the request routes): /api/metrics' boundaries. CLAUDE.md: "413
// over 16 KiB or 50 events", so exactly 50 events and exactly 16 KiB are accepted.
// - 70631-5 (mutants MT1, MT2): src/lib/metrics-client.ts:59 `const MAX_BATCH = 50; // the route
//   rejects more than this in one body` and :126/:134 flush full batches of exactly 50, so a
//   route that refused 50 (`events.length >= MAX_EVENTS` at route.ts:38) would drop every full
//   batch with a 413 nobody reads (a beacon); lane 70162's M43 test held only the 51 side. The body
//   cap's boundary (:30 `raw.length >= MAX_BODY_BYTES`) had no test either. ASCII bodies, so the
//   byte count and the code-unit count agree (70631-1 is about where they differ).
// - 70631-6 (mutant MT3): route.ts:42 skips an entry that is not an object; without it a `null`
//   entry throws at the destructuring on :43, the catch at :66 swallows it and the whole batch,
//   good events included, is lost behind the usual 204. Mutant MT4 (:44 `||` as `&&`) loses it
//   the same way: an entry with a string page and no event (or the reverse) reaches `.slice` on
//   undefined at :51-52.
// - 70631-7 (mutants MT5, MT6): the route cuts the event name to 64 (:52) and the meta to 200
//   (:54); recordClientMetrics (src/lib/db.ts, "INSERT INTO client_metrics") stores them as given,
//   so the route is the only bound. Lane 70162's test holds the session and page cuts only.
// Stubs as in tests/lane70162-metrics-bounds.test.ts.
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

describe("/api/metrics boundaries (lane 70631)", () => {
  beforeEach(() => {
    state.afterQueue = [];
    state.recorded = [];
  });

  it("70631-5 (MT1): a full client batch of exactly 50 events is recorded", async () => {
    const events = Array.from({ length: 50 }, (_, i) => ({ page: "/home", event: "fcp", value: i }));
    const res = await post(JSON.stringify({ session: "s1", u: "aaaaaaaaaaaa", events }));
    await flush();
    expect({ status: res.status, rows: (state.recorded[0] ?? []).length }).toEqual({ status: 204, rows: 50 });
  });

  it("70631-5 (MT2): a body of exactly 16 KiB is recorded", async () => {
    const head = JSON.stringify({ session: "s1", u: "aaaaaaaaaaaa", events: [{ page: "/home", event: "fcp", value: 1, meta: "" }] });
    // Pad the meta so the whole body is exactly 16,384 bytes (ASCII: bytes = code units).
    const raw = head.replace('"meta":""', `"meta":"${"m".repeat(16 * 1024 - head.length)}"`);
    expect(new TextEncoder().encode(raw).length).toBe(16 * 1024);
    const res = await post(raw);
    await flush();
    expect({ status: res.status, rows: (state.recorded[0] ?? []).length }).toEqual({ status: 204, rows: 1 });
  });

  it("70631-6 (MT3, MT4): a malformed entry is skipped, and the batch's good events are still recorded", async () => {
    const res = await post(
      JSON.stringify({
        session: "s1",
        u: "aaaaaaaaaaaa",
        events: [null, "x", 7, { page: "/home" }, { event: "lcp" }, { page: "/home", event: "fcp", value: 1 }],
      }),
    );
    await flush();
    expect({ status: res.status, recorded: state.recorded }).toEqual({
      status: 204,
      recorded: [[{ session: "s1", page: "/home", event: "fcp", value: 1, meta: null, at: null }]],
    });
  });

  it("70631-7 (MT5, MT6): the event name is cut to 64 characters and the meta to 200", async () => {
    const res = await post(
      JSON.stringify({ session: "s1", u: "aaaaaaaaaaaa", events: [{ page: "/home", event: "e".repeat(500), meta: "m".repeat(5000) }] }),
    );
    await flush();
    const [row] = state.recorded[0] as { event: string; meta: string }[];
    expect({ status: res.status, event: row.event.length, meta: row.meta.length }).toEqual({ status: 204, event: 64, meta: 200 });
  });

  // Lane 70672, finding 70661-2: MT2 pins the accepted 16,384; this pins the refused 16,385
  // (route.ts:30 `> MAX_BODY_BYTES`; a `+ 1` there records it). The euro sign is 3 UTF-8 bytes
  // and 1 code unit, so that body is 16,385 bytes in about 5,500 code units.
  it.each([
    ["ASCII", "m"],
    ["multi-byte", "€"],
  ])("70661-2 (%s): a body of exactly 16,385 bytes is refused with 413 and nothing recorded", async (_label, pad) => {
    const head = JSON.stringify({ session: "s1", u: "aaaaaaaaaaaa", events: [{ page: "/home", event: "fcp", value: 1, meta: "" }] });
    const room = 16 * 1024 + 1 - new TextEncoder().encode(head).length;
    const per = new TextEncoder().encode(pad).length;
    const raw = head.replace('"meta":""', `"meta":"${pad.repeat(Math.floor(room / per)) + "m".repeat(room % per)}"`);
    expect(new TextEncoder().encode(raw).length).toBe(16 * 1024 + 1);
    const res = await post(raw);
    await flush();
    expect({ status: res.status, recorded: state.recorded }).toEqual({ status: 413, recorded: [] });
  });
});
