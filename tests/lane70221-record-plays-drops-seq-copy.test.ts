// Lane 70221 (finding 70156-4, hand mutant M14 of lane 70156): recordPlays drops the request's shared
// copy of write_seq after a write that bumped it (src/lib/db.ts, `if (changed) dropWriteSeqCache(u);`),
// so a read later in the same request keys off the new marker (db.ts dropWriteSeqCache: "exactly what
// refreshHistoryAction does (sync, then re-read the day)"). No test held it: outside a request React
// cache() is a pass-through, so every test read the marker afresh. When a play lands the skip pass
// drops the copy too; a tick that lands no play but rewrites a track row (new album art) has only
// this line.
//
// Here one "request" is the whole file: react's cache() is replaced by a memo (what React gives a
// Server Component per request), and next/cache by the faithful stub (tests/stubs/
// next-cache-faithful.ts) the isolation suite uses. Real store (tests/setup.ts), no Spotify.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react", async (orig) => {
  const real = (await orig()) as typeof import("react");
  const cache = <A extends unknown[], R>(fn: (...a: A) => R) => {
    const memo = new Map<string, R>();
    return (...a: A): R => {
      const k = JSON.stringify(a);
      if (!memo.has(k)) memo.set(k, fn(...a));
      return memo.get(k) as R;
    };
  };
  return { ...real, cache, default: { ...real, cache } };
});
vi.mock("next/cache", async () => await import("./stubs/next-cache-faithful"));

import { __cache } from "./stubs/next-cache-faithful";
import { ownerStore } from "./owner-store";
import { play, resetStore } from "./adversarial/helpers";

const store = ownerStore();

describe("70156-4: the read after a no-insert track rewrite, in the same request, sees the new row", () => {
  beforeEach(async () => {
    await resetStore();
    __cache.clear();
  });

  it("control: the day read after the first harvest lists the play with no art", async () => {
    const at = new Date(Date.now() - 5 * 60_000).toISOString();
    await store.recordPlays([play("x", at, 200_000)]);
    const rows = await store.getPlaysByDay(at.slice(0, 10), 0);
    expect(rows.map((r) => r.id)).toEqual(["x"]);
    expect(rows[0].albumImage).toBeNull();
  });

  it("new album art on a tick that lands no play reaches the day read that follows", async () => {
    const at = new Date(Date.now() - 5 * 60_000).toISOString();
    const day = at.slice(0, 10);
    const X = play("x", at, 200_000);
    await store.recordPlays([X]);
    const before = await store.getPlaysByDay(day, 0);
    expect(before.find((r) => r.id === "x")?.albumImage).toBeNull();
    expect(await store.recordPlays([{ ...X, albumImage: "https://i.scdn.co/image/new" }])).toBe(0);
    const after = await store.getPlaysByDay(day, 0);
    expect(after.find((r) => r.id === "x")?.albumImage).toBe("https://i.scdn.co/image/new");
  });
});
