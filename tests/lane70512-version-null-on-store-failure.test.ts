// Lane 70512 (hand mutants over db.ts's search-payload and slow-marker sections). Both payload
// versions must be null when the store cannot say what is current, so the routes serve a fresh,
// untagged body instead of minting a cache entry and an ETag under a guessed version (db.ts
// getLibraryIndexVersion's doc, audit 2026-08-19 T2.4; slowSeq's catch, wave-2 finding J: "Any
// store failure past the liveKey read must ALSO resolve to null"). No test made the store fail
// under either read. Known answers over the throwaway local SQLite file (tests/setup.ts): a
// trigger refuses the slow marker's publish, then `meta` is renamed away so every version read fails.
// Each case restores what it changed: the trigger is dropped and `meta` renamed back, each in a `finally`.
import { describe, expect, it } from "vitest";
import { ownerStore } from "./owner-store";
import { rawClient, resetStore } from "./adversarial/helpers";

const store = ownerStore();

describe("lane 70512: versions on a failing store", () => {
  it("control: a readable store gives both versions", async () => {
    await resetStore();
    const c = await rawClient();
    await c.execute("INSERT INTO meta (key, value) VALUES ('write_seq', '7') ON CONFLICT(key) DO UPDATE SET value = '7'");
    expect(await store.getHistoryIndexVersion()).toBe("7");
    expect(await store.getLibraryIndexVersion()).toBe("0");
  }, 120_000);

  it("the slow marker's publish failing gives a null history version, not the live seq", async () => {
    await resetStore();
    const c = await rawClient();
    await c.execute("INSERT INTO meta (key, value) VALUES ('write_seq', '7') ON CONFLICT(key) DO UPDATE SET value = '7'");
    await c.execute(
      `CREATE TRIGGER lane70512_refuse_pub BEFORE INSERT ON meta WHEN NEW.key = 'slow_seq_pub'
       BEGIN SELECT RAISE(ABORT, 'lane70512: publish refused'); END`,
    );
    try {
      expect(await store.getHistoryIndexVersion()).toBeNull();
    } finally {
      await c.execute("DROP TRIGGER lane70512_refuse_pub");
    }
  }, 120_000);

  it("meta unreadable: both versions are null", async () => {
    await resetStore();
    const c = await rawClient();
    await c.execute("INSERT INTO meta (key, value) VALUES ('library_seq', '20') ON CONFLICT(key) DO UPDATE SET value = '20'");
    expect(await store.getLibraryIndexVersion()).toBe("20");
    await c.execute("ALTER TABLE meta RENAME TO meta_lane70512");
    try {
      expect(await store.getLibraryIndexVersion()).toBeNull();
      expect(await store.getHistoryIndexVersion()).toBeNull();
    } finally {
      await c.execute("ALTER TABLE meta_lane70512 RENAME TO meta");
    }
  }, 120_000);
});
