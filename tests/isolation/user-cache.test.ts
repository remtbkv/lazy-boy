// userCache (PLAN.md §6.2 layer 4, T2's helper half): the one wrapper around unstable_cache.
// Run against a stub that keys the way Next does, so a key that forgets the user collides
// here the way it would in production. db.ts's seven cached reads move onto this helper in
// Phase 1's turn (they are in a file queued lanes edit); T2 over them is pending.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { rawClient, resetStore } from "../adversarial/helpers";
import { A, B } from "./harness";

vi.mock("next/cache", async () => await import("../stubs/next-cache-faithful"));
// The cache-stamp row rides afterResponse() (finding 70128-6): after() collects its callbacks the
// way Next holds them until the response is out, and the forged-entry case drains them first.
const pending = vi.hoisted(() => ({ tasks: [] as (() => unknown)[] }));
vi.mock("next/server", () => ({ after: (task: () => unknown) => void pending.tasks.push(task) }));
async function drainAfter() {
  while (pending.tasks.length) await Promise.all(pending.tasks.splice(0).map((t) => t()));
}
const { __cache } = await import("../stubs/next-cache-faithful");
const { expireUserCache, userCache, userCacheTag } = await import("@/lib/user-cache");

const EPOCH = "e1";
/** The isolation events the server recorded (Phase 1: telemetry rows, PLAN.md §6.5). */
async function reported(): Promise<{ code: string; uid: string }[]> {
  const c = await rawClient();
  const r = await c.execute("SELECT meta FROM client_metrics WHERE event = 'isolation' ORDER BY id");
  return r.rows.map((row) => {
    const [code, uid] = String(row.meta).split("|");
    return { code, uid };
  });
}
beforeEach(async () => {
  __cache.clear();
  await resetStore();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

// A "store" whose answers name the user, with equal version counters for both users: the
// collision the per-user databases make likely (01a §5: small integers collide).
const data: Record<string, string> = { [A]: "A-only-history", [B]: "B-only-history" };
const version = 7;

describe("userCache", () => {
  it("equal counters: A then B each get their own value, and each is cached", async () => {
    let reads = 0;
    const read = userCache(
      "history",
      async (uid, v: number) => (reads++, `${data[uid]}@${v}`),
      ["shape-1"],
      { revalidate: 60 },
    );
    expect(await read(A, EPOCH, version)).toBe("A-only-history@7");
    expect(await read(B, EPOCH, version)).toBe("B-only-history@7");
    expect(await read(A, EPOCH, version)).toBe("A-only-history@7");
    expect(await read(B, EPOCH, version)).toBe("B-only-history@7");
    expect(reads).toBe(2);
    expect(await reported()).toEqual([]);
  });

  it("the uid and the store epoch are in every key", async () => {
    const read = userCache("k", async (uid) => data[uid], ["s"], { revalidate: 60 });
    await read(A, EPOCH);
    await read(A, "e2");
    const keys = __cache.keys();
    expect(keys).toHaveLength(2);
    for (const k of keys) expect(k).toContain(A);
    expect(keys.some((k) => k.includes("e2"))).toBe(true);
  });

  it("a forged entry under B's key stamped with A is refused, B served uncached, an event recorded", async () => {
    const read = userCache("history-forged", async (uid) => data[uid], ["shape-1"], { revalidate: 60 });
    await read(B, EPOCH); // creates B's real key
    const [bKey] = __cache.keys();
    __cache.forge(bKey, { o: A, v: "A-only-history" });
    expect(await read(B, EPOCH)).toBe("B-only-history");
    await drainAfter();
    expect(await reported()).toEqual([{ code: "cache-stamp", uid: undefined }]); // no uid (lane 71551)
  });

  it("two wrappers with the same key parts cannot share a name", () => {
    userCache("dup", async () => 1, ["x"], { revalidate: 60 });
    expect(() => userCache("dup", async () => 2, ["x"], { revalidate: 60 })).toThrow(/name/);
  });

  it("under next dev a module reload may register its names again", () => {
    const env = process.env as Record<string, string | undefined>;
    const was = env.NODE_ENV;
    env.NODE_ENV = "development";
    try {
      userCache("reloaded", async () => 1, [], { revalidate: 60 });
      expect(() => userCache("reloaded", async () => 1, [], { revalidate: 60 })).not.toThrow();
    } finally {
      env.NODE_ENV = was;
    }
  });

  it("every entry carries its user's tag, and expiring a departed user's leaves another's", async () => {
    const read = userCache("tagged", async (uid) => data[uid], ["s"], { revalidate: 60 });
    await read(A, EPOCH);
    await read(B, EPOCH);
    expect(__cache.keys().map((k) => __cache.tagsOf(k))).toEqual([[userCacheTag(A)], [userCacheTag(B)]]);
    expireUserCache(B);
    const left = __cache.keys();
    expect(left).toHaveLength(1);
    expect(left[0]).toContain(A);
  });

  it("a wrapper's callback captured in a closure is still told apart by its name", async () => {
    const one = userCache("one", async (uid) => `one:${data[uid]}`, [], { revalidate: 60 });
    const two = userCache("two", async (uid) => `two:${data[uid]}`, [], { revalidate: 60 });
    expect(await one(A, EPOCH)).toBe("one:A-only-history");
    expect(await two(A, EPOCH)).toBe("two:A-only-history");
  });
});
