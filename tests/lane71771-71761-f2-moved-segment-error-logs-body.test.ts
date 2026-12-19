// Lane 71771, finding 71761 F2 (lane 71761's attack on fix/71730-port; its test, brought in and extended). A
// user's segment body in the server log.
//
// db.ts historySegmentCached's callback throws when the store moved past the version it was asked for. It used to
// hang the body it had just read on that error (`Object.assign(new Error("history segment moved"),
// { segmentMoved: true, body })`) so getHistorySegment could answer it uncached. On a cache MISS that error
// reaches getHistorySegment's catch and nobody else. On a STALE hit (an entry older than its 24 h `revalidate`,
// which every past month's entry is a day after it was built) Next runs the callback in the background and logs
// what it throws: `console.error(\`revalidating cache with key: ${invocationKey}\`, err)` (next 16.2.6
// dist/server/web/spec-extension/unstable-cache.js, the isStale branch). Node prints an Error's own properties two
// levels deep, so the line carried the body's uid, image URLs, album names and "From" names (playlist, artist and
// album context names).
//
// Scenario: A opens Home on a browser with no stored segments more than a day after a month's entry was cached.
// The page's own sync (or the cron tick, a playlist re-page, a renamed context) bumps that month between the
// route's manifest read and the background rebuild's read. A's album and playlist names for that month were
// written to the function log, which Rem and any agent that reads the logs can see.
//
// The fix: the error carries nothing of the body; db.ts keeps the body in a WeakMap keyed by the error, which
// getHistorySegment's catch reads. The second case pins that the miss path still answers the moved body.
import { format } from "node:util";
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", async () => await import("./stubs/next-cache-stale-71761"));

import { __cache } from "./stubs/next-cache-stale-71761";
import { forUserAt, type UserStore } from "@/lib/db";
import { A, PLAY_DAY, playOf, seedUser, useUserFiles } from "./isolation/user-dbs";

const SEG = PLAY_DAY.slice(0, 7);
// The first open builds the store file's schema; under a full suite's load that took over vitest's 10 s hook
// default here (out/f2-run2-hook-timeout-under-load.log, lane 71771).
const SLOW = 60_000;
let a: UserStore;

beforeAll(async () => {
  useUserFiles();
  a = forUserAt(A, "f2-a");
  await seedUser(a, "A");
}, SLOW);

describe("71761 F2: the 'history segment moved' error and Next's stale revalidation", () => {
  it("a stale entry whose month moved: the server log line carries none of A's listening", async () => {
    const row = (await a.getHistoryManifest()).segments.find(([s]) => s === SEG)!;
    const first = await a.getHistorySegment(SEG, row[1]);
    expect(JSON.stringify(first)).toContain("A-only-album");
    expect(__cache.keys().some((k) => k.includes("u,history-segment,"))).toBe(true);

    // A day later the entry is stale. The route reads the manifest (still row[1])...
    __cache.staleAll();
    // ...a write moves the month (a play lands)...
    await a.recordPlays([playOf("A", 6, 30)]);
    expect((await a.getHistoryManifest()).segments.find(([s]) => s === SEG)![1]).toBeGreaterThan(row[1]);
    // ...and the route asks for the version it read.
    const logged: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void logged.push(format(...args)));
    const served = await a.getHistorySegment(SEG, row[1]);
    await __cache.settle();
    spy.mockRestore();

    // The request is answered (the stale entry, A's own).
    expect(served?.u).toBe(A);
    // What reached console.error: Next's line for the callback that threw, and only that line.
    expect(logged.length).toBe(1);
    expect(logged[0]).toContain("history segment moved");
    const text = logged.join("\n");
    expect(text).not.toContain("A-only-album");
    expect(text).not.toContain("A-only-ctx");
    expect(text).not.toContain("i.scdn.co");
  }, SLOW);

  it("a cache miss whose month moved still answers the store's current body, uncached, and logs nothing", async () => {
    __cache.clear();
    const row = (await a.getHistoryManifest()).segments.find(([s]) => s === SEG)!;
    await a.recordPlays([playOf("A", 7, 20)]);
    const now = (await a.getHistoryManifest()).segments.find(([s]) => s === SEG)!;
    expect(now[1]).toBeGreaterThan(row[1]);
    const logged: unknown[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void logged.push(args));
    const served = await a.getHistorySegment(SEG, row[1]);
    spy.mockRestore();
    expect(logged).toEqual([]);
    expect(served?.u).toBe(A);
    expect(served?.v.endsWith(`.${now[1]}`)).toBe(true);
    expect(JSON.stringify(served)).toContain("A-only-album");
    // Thrown, so nothing was cached under the version the caller asked for.
    expect(__cache.keys().some((k) => k.includes("u,history-segment,"))).toBe(false);
  }, SLOW);
});
