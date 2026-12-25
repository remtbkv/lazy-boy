// Finding 70154-2 (lane 70217, from lane 70154's planted-leak pass, mutant 6). Every cached read
// is keyed on the store epoch (src/lib/db.ts passes `await u.epoch()` to each userCache wrapper):
// a restored database writes a new store_epoch and starts its counters over, so a version it
// re-issues must not meet an entry cached before the restore (PLAN §4.5, user-cache.ts's header).
// cached-reads.test.ts checks the uid in every key but never the epoch, so a constant in the
// epoch's place passed the suite. Here, for each of cached-reads.test.ts's seven READS: the same
// user, the same database name and the same counters (write_seq, library_seq, slow_seq_pub) on
// both sides of a restore, a new epoch and other rows after it (names prefixed `restored-`,
// durations doubled), and a fresh instance (the opened-database map cleared, as on a new
// serverless instance sharing the Data Cache). The read after the restore must answer what an
// uncached read answers. The control: the same rewrite without a new epoch IS served from the
// entry cached before it, so the cache is in play and only the epoch separates the two.
//
// Stubbed: next/cache with the faithful stub (Next 16.2.6's keying); next/server's after (the
// isolation report it defers is dropped). Real: db.ts and user-cache.ts against throwaway local files.
import { createClient } from "@libsql/client";
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", async () => await import("../stubs/next-cache-faithful"));
vi.mock("next/server", () => ({ after: () => {} }));

import { __cache } from "../stubs/next-cache-faithful";
import { forUserAt, type UserStore } from "@/lib/db";
import { A, PLAY_DAY, playToday, seedUser, useUserFiles } from "./user-dbs";

// rewrite() doubles the song's 200 s, and the play must still have started today.
const { day: TODAY, playedAt: PLAYED_TODAY } = playToday(400_000);

// cached-reads.test.ts's READS: each wrapper by its userCache name, with the read that reaches it.
const READS: Record<string, (s: UserStore) => Promise<unknown>> = {
  "all-time-plays": (s) => s.getAllTimePlays(10),
  "daily-stats": (s) => s.getDailyStats(0, 30),
  "plays-by-day-frozen": (s) => s.getPlaysByDay(PLAY_DAY, 0),
  "plays-by-day-live": (s) => s.getPlaysByDay(TODAY, 0),
  "library-index": async (s) => s.getLibraryIndex(await s.getLibraryIndexVersion()),
  "history-index": async (s) => s.getHistoryIndex(await s.getHistoryIndexVersion()),
  "stored-playlists": (s) => s.getStoredPlaylists(),
};

const COUNTERS = ["write_seq", "library_seq", "slow_seq_pub"];

function client(db: string) {
  return createClient({ url: (process.env.STORE_URL_TEMPLATE as string).replaceAll("{db}", db) });
}

/** A new instance's view: the open (and the epoch it reads) is re-read on the next statement. */
function forgetOpens(): void {
  (globalThis as unknown as { __lbOpened?: Map<string, unknown> }).__lbOpened?.clear();
}

/** cached-reads.test.ts's seed: A's rows plus a play a few minutes ago, so today is a LIVE day. */
async function seed(s: UserStore): Promise<void> {
  await seedUser(s, "A");
  await s.recordPlays([
    {
      trackId: "t8",
      name: "A-only-song-8",
      artist: "A-only-artist",
      uri: "spotify:track:t8",
      album: null,
      albumImage: null,
      durationMs: 200_000,
      playedAt: PLAYED_TODAY,
      contextType: null,
      contextUri: null,
    },
  ]);
}

/** Other rows under the same counters, with a new store_epoch when `epoch` is given (a restore)
 *  or the old one kept (the control). */
async function rewrite(db: string, epoch: string | null): Promise<void> {
  const c = client(db);
  try {
    const r = await c.execute({
      sql: `SELECT key, value FROM meta WHERE key IN (${COUNTERS.map(() => "?").join(", ")})`,
      args: COUNTERS,
    });
    const kept = r.rows.map((x) => ({ key: String(x.key), value: x.value === null ? null : String(x.value) }));
    await c.executeMultiple(
      `UPDATE tracks SET name = 'restored-' || name, duration_ms = duration_ms * 2;
       UPDATE playlists SET name = 'restored-' || name;`,
    );
    if (epoch !== null) {
      await c.execute({ sql: "UPDATE meta SET value = ? WHERE key = 'store_epoch'", args: [epoch] });
    }
    for (const k of kept) {
      await c.execute({ sql: "UPDATE meta SET value = ? WHERE key = ?", args: [k.value, k.key] });
    }
  } finally {
    c.close();
  }
}

beforeAll(() => {
  useUserFiles();
});

describe("a restored database never reads entries cached before the restore", () => {
  for (const [name, read] of Object.entries(READS)) {
    it(`${name}: same uid, database and counters, new epoch → the restored rows`, async () => {
      __cache.clear();
      forgetOpens();
      const db = `ep-${name}`;
      const s = forUserAt(A, db);
      await seed(s);
      const before = JSON.stringify(await read(s));
      expect(__cache.keys().some((k) => k.includes(`u,${name},${A},`)), `${name} was not cached`).toBe(true);

      await rewrite(db, "restoredepch");
      forgetOpens();
      const fresh = forUserAt(A, db);
      expect(await fresh.storeEpoch()).toBe("restoredepch");
      const after = JSON.stringify(await read(fresh));

      __cache.clear();
      const truth = JSON.stringify(await read(forUserAt(A, db)));
      expect(truth, `the rewrite left ${name}'s answer as it was`).not.toBe(before);
      expect(after, `${name} served an entry cached before the restore`).toBe(truth);
      // The key parts end at the epoch for the reads that add none of their own.
      expect(__cache.keys().some((k) => /^[,-]/.test(k.split(`u,${name},${A},restoredepch`)[1] ?? ""))).toBe(true);
      // 70475-16, lane 70574: each case seeds, rewrites and reopens a fresh file; 483-8,932 ms alone at load 27-214, over 15 s in a full run.
    }, 60_000);

    it(`${name}: control, the same rewrite under the same epoch is served from the cache`, async () => {
      __cache.clear();
      forgetOpens();
      const db = `same-${name}`;
      const s = forUserAt(A, db);
      await seed(s);
      const before = JSON.stringify(await read(s));

      await rewrite(db, null);
      forgetOpens();
      const after = JSON.stringify(await read(forUserAt(A, db)));

      __cache.clear();
      const truth = JSON.stringify(await read(forUserAt(A, db)));
      expect(truth, `the rewrite left ${name}'s answer as it was`).not.toBe(before);
      expect(after, `${name} was not served from the entry cached before the rewrite`).toBe(before);
    });
  }
});
