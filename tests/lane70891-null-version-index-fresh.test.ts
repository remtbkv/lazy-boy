// Lane 70891 (review of c96dbfa2). db.ts getLibraryIndex and getHistoryIndex read fresh and cache
// nothing when the version is null: "Null version = the store couldn't say what's current. Read
// fresh and DON'T cache: an entry minted under a guessed key would be served to every later
// request that also fails the version read (audit 2026-08-19, T2.4)". The search routes take that
// branch when their version read fails (search/library/route.ts:33, search/history/route.ts:23).
// lane70631-search-version-unknown stubs the store, and every other null-version read in tests/
// reads once, so `version === null` as `false` (the read cached under a null key) passed the full
// suite at fc8f46b1, and passed the 32 test files c96dbfa2 deleted or edited too.
//
// next/cache is the faithful stub (tests/stubs/next-cache-faithful.ts), which keys and holds values
// the way Next's unstable_cache does; the default stub passes through and could not tell. Known
// answers over the throwaway local SQLite file (tests/setup.ts). The control shows the faithful
// cache does hold a versioned read, so the null case's fresh answer is the branch, not the stub.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ownerStore } from "./owner-store";
import { play, resetStore, track } from "./adversarial/helpers";

vi.mock("next/cache", () => import("./stubs/next-cache-faithful"));

const store = ownerStore();
const libNames = async (v: string | null) => (await store.getLibraryIndex(v)).tracks.map((t) => t[0]).sort();
const hisNames = async (v: string | null) => (await store.getHistoryIndex(v)).tracks.map((t) => t[0]).sort();

describe("70891: a null-version payload read is fresh every time", () => {
  beforeEach(async () => {
    const { __cache } = await import("./stubs/next-cache-faithful");
    __cache.clear();
    await resetStore();
  }, 120_000);

  it("library: a Liked Song added between two null-version reads is in the second", async () => {
    await store.storeSavedTracks([track("l70891a")]);
    expect(await libNames(null)).toEqual(["Song l70891a"]);
    await store.storeSavedTracks([track("l70891a"), track("l70891b")]);
    expect(await libNames(null)).toEqual(["Song l70891a", "Song l70891b"]);
  });

  it("history: a play recorded between two null-version reads is in the second", async () => {
    await store.recordPlays([play("h70891a", "2026-12-09T10:00:00.000Z", 200_000)]);
    expect(await hisNames(null)).toEqual(["Song h70891a"]);
    await store.recordPlays([play("h70891b", "2026-12-09T11:00:00.000Z", 200_000)]);
    expect(await hisNames(null)).toEqual(["Song h70891a", "Song h70891b"]);
  });

  it("control: the same reads under one fixed version are cached, so the second misses the new row", async () => {
    await store.storeSavedTracks([track("l70891c")]);
    await store.recordPlays([play("h70891c", "2026-12-09T10:00:00.000Z", 200_000)]);
    expect(await libNames("v70891")).toEqual(["Song l70891c"]);
    expect(await hisNames("v70891")).toEqual(["Song h70891c"]);
    await store.storeSavedTracks([track("l70891c"), track("l70891d")]);
    await store.recordPlays([play("h70891d", "2026-12-09T11:00:00.000Z", 200_000)]);
    expect(await libNames("v70891")).toEqual(["Song l70891c"]);
    expect(await hisNames("v70891")).toEqual(["Song h70891c"]);
  });
});
