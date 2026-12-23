// Lane 70512 (hand mutants over db.ts's search-payload and slow-marker sections). The history
// payload's version is the slow marker (db.ts slowSeqInner): it moves to the live write_seq only
// when write_seq moved AND the published copy is >= 10 min old ("Publish rule", db.ts). Lane
// 8592's case pins that it does NOT move inside the window; nothing pinned that it DOES move once
// the window has passed, so a slow marker that never moves again (the history search payload and
// Home's day list served from a frozen browser copy) passed the suite. The library version's
// absent-row default is pinned too: library_seq starts at 1 on its first bump (librarySeqStmt),
// so the "no row yet" version must differ from "1" or the first library sync leaves the ETag as it was.
// Known answers over the throwaway local SQLite file (tests/setup.ts); write_seq is set raw.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownerStore } from "./owner-store";
import { rawClient, resetStore } from "./adversarial/helpers";

const store = ownerStore();
const T0 = Date.parse("2026-12-09T15:00:00.000Z");
const MIN = 60_000;

async function setWriteSeq(v: number): Promise<void> {
  const c = await rawClient();
  await c.execute({
    sql: "INSERT INTO meta (key, value) VALUES ('write_seq', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    args: [String(v)],
  });
}

describe("lane 70512: the slow marker moves once its window has passed", () => {
  beforeEach(async () => {
    await resetStore();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(T0));
  });
  afterEach(() => vi.useRealTimers());

  it("holds inside the window, moves at exactly 10 min (the published copy is >= 10 min old)", async () => {
    await setWriteSeq(5);
    expect(await store.getHistoryIndexVersion()).toBe("5"); // first read publishes the live seq
    await setWriteSeq(6);
    vi.setSystemTime(new Date(T0 + 3 * MIN));
    expect(await store.getHistoryIndexVersion()).toBe("5");
    vi.setSystemTime(new Date(T0 + 10 * MIN - 1));
    expect(await store.getHistoryIndexVersion()).toBe("5");
    vi.setSystemTime(new Date(T0 + 10 * MIN));
    expect(await store.getHistoryIndexVersion()).toBe("6");
    // ...and the new copy starts its own window.
    await setWriteSeq(7);
    vi.setSystemTime(new Date(T0 + 15 * MIN));
    expect(await store.getHistoryIndexVersion()).toBe("6");
    vi.setSystemTime(new Date(T0 + 21 * MIN));
    expect(await store.getHistoryIndexVersion()).toBe("7");
  });

  it("an unchanged live marker keeps the published copy past the window", async () => {
    await setWriteSeq(5);
    expect(await store.getHistoryIndexVersion()).toBe("5");
    vi.setSystemTime(new Date(T0 + 60 * MIN));
    expect(await store.getHistoryIndexVersion()).toBe("5");
  });

  it("compares seqs as numbers: 9 published, live 10, past the window, publishes 10", async () => {
    await setWriteSeq(9);
    expect(await store.getHistoryIndexVersion()).toBe("9");
    await setWriteSeq(10);
    vi.setSystemTime(new Date(T0 + 11 * MIN));
    expect(await store.getHistoryIndexVersion()).toBe("10");
  });
});

describe("lane 70512: the library version moves on the first library_seq bump", () => {
  beforeEach(resetStore);

  it("no library_seq row reads as a version the first bump (to 1) changes", async () => {
    const c = await rawClient();
    expect((await c.execute("SELECT value FROM meta WHERE key = 'library_seq'")).rows).toHaveLength(0);
    const before = await store.getLibraryIndexVersion();
    await store.storePlaylists(
      [{ id: "pl-1", name: "Road", ownerId: "me", image: null, trackCount: 0 }],
      "me",
    );
    expect(String((await c.execute("SELECT value FROM meta WHERE key = 'library_seq'")).rows[0]?.value)).toBe("1");
    const after = await store.getLibraryIndexVersion();
    expect(after).toBe("1");
    expect(after).not.toBe(before);
  });
});
