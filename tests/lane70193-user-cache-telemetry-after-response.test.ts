// Lane 70193, finding 70128-6 (from lane 70128's lane70128-user-cache-awaits-telemetry test).
// userCache awaited the `cache-stamp` isolation row's telemetry write before serving the right
// user's data, against db.ts's "a user path never awaits" the telemetry client and GOTCHAS "Two
// clients". 75a9cf0 (70113-4) moved the owner-mismatch caller onto afterResponse(); the
// cache-stamp caller now rides it too. Here after() collects its callbacks the way Next holds
// them until the response is out (tests/telemetry-after.test.ts), and the telemetry write is held
// until the test lets it go, standing in for a frozen telemetry host.
// No store, no network: @/lib/db is a stub, next/cache is the faithful stub the isolation suite uses.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { A, B } from "./isolation/harness";

const held = vi.hoisted(() => ({ hold: true, release: [] as (() => void)[], tasks: [] as (() => unknown)[] }));
vi.mock("next/server", () => ({ after: (task: () => unknown) => void held.tasks.push(task) }));
vi.mock("next/cache", async () => await import("./stubs/next-cache-faithful"));
vi.mock("@/lib/db", () => ({
  recordClientMetrics: vi.fn(() => (held.hold ? new Promise<void>((r) => held.release.push(r)) : Promise.resolve())),
}));
const { __cache } = await import("./stubs/next-cache-faithful");
const { userCache } = await import("@/lib/user-cache");
const { recordClientMetrics } = await import("@/lib/db");

/** The response has gone out: run what after() was handed, the telemetry host answering again. */
async function drainAfter() {
  letTelemetryGo();
  held.hold = false;
  while (held.tasks.length) await Promise.all(held.tasks.splice(0).map((t) => t()));
}
function letTelemetryGo() {
  for (const r of held.release.splice(0)) r();
}

const data: Record<string, string> = { [A]: "A-only-history", [B]: "B-only-history" };
const WAIT_MS = 1_000;

beforeEach(() => {
  __cache.clear();
  held.tasks.length = 0;
  held.hold = true;
  vi.mocked(recordClientMetrics).mockClear();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

async function forgedRead(name: string) {
  const read = userCache(name, async (uid) => data[uid], ["s"], { revalidate: 60 });
  await read(B, "e1");
  const [bKey] = __cache.keys();
  __cache.forge(bKey, { o: A, v: "A-only-history" });
  return read(B, "e1");
}

describe("userCache and a frozen telemetry host, lane 70193 (70128-6)", () => {
  it("serves B's own data without waiting on the isolation row's write", async () => {
    const answer = forgedRead("history-frozen-telemetry");
    const waited = new Promise<string>((r) => setTimeout(() => r(`still waiting after ${WAIT_MS} ms`), WAIT_MS));
    const first = await Promise.race([answer, waited]);
    letTelemetryGo();
    await answer;
    await drainAfter();
    expect(first).toBe("B-only-history");
  });

  it("control: the cache-stamp row for B is written once the after() queue drains", async () => {
    held.hold = false; // a telemetry host that answers at once
    expect(await forgedRead("history-row-lands")).toBe("B-only-history");
    await drainAfter();
    expect(vi.mocked(recordClientMetrics).mock.calls.map((c) => [c[0][0].meta, c[1]])).toEqual([
      ["cache-stamp", undefined], // no uid in the row (lane 71551)
    ]);
  });
});
