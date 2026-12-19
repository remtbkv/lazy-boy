// Lane 8175 (finding 8150-2, from lane 8150's probe): one library sync refreshes the cached
// all-time totals and Home's payload at most once, however many changed playlists land a first
// duration, and the totals it leaves are the ones the per-playlist refresh left. Each imported
// song is a 45 s play of a 200 s song, so it turns into a skip once its duration lands.
// SQLite triggers on meta count each write of alltime_stats and home_payload.
import { describe, expect, it } from "vitest";
import { syncLibrary } from "@/lib/sync/library";
import { ownerStore } from "./owner-store";
import { exportRow, play, q, runScript, writeExport } from "./lane8111-helpers";

const owner = ownerStore();
const K = 5;
const t = (id: string) => ({
  id, artist: "Artist", title: `Song ${id}`, uri: `spotify:track:${id}`, album: "Album", albumImage: null, durationMs: 200_000,
});

async function counters() {
  await q("CREATE TABLE IF NOT EXISTS probe_log (key TEXT)");
  for (const ev of ["INSERT", "UPDATE"]) {
    await q(`CREATE TRIGGER IF NOT EXISTS probe_${ev.toLowerCase()} AFTER ${ev} ON meta
             WHEN NEW.key IN ('alltime_stats', 'home_payload')
             BEGIN INSERT INTO probe_log (key) VALUES (NEW.key); END`);
  }
  await q("DELETE FROM probe_log");
}
const count = async (key: string) =>
  Number((await q("SELECT COUNT(*) AS n FROM probe_log WHERE key = ?", [key]))[0].n);
const writes = async () => `alltime_stats writes=${await count("alltime_stats")} home_payload writes=${await count("home_payload")}`;
const metaJson = async (key: string) =>
  JSON.parse(String((await q("SELECT value FROM meta WHERE key = ?", [key]))[0].value));

async function importSong(id: string, day: string) {
  await owner.recordPlays([play(`pre-${id}`, `${day}T10:00:00.000Z`, 200_000)]);
  const dir = writeExport(id, [exportRow(id, `${day}T10:00:45Z`, 45_000)]);
  expect(runScript("import-extended-history.mjs", [dir, "--window", `${day}T09:00:00Z/${day}T12:00:00Z`]).out).toContain(
    "1 inserted",
  );
}

// A scripted Spotify: each playlist PL<n> of `prefix` holds the one song `<prefix><n>`.
function spotify(prefix: string, n: number, liked: string[] = [], failAt?: number) {
  const playlists = Array.from({ length: n }, (_, i) => ({
    id: `${prefix}PL${i}`, name: `${prefix}PL${i}`, ownerId: "me", image: null, trackCount: 1, snapshot: `${prefix}s${i}`,
  }));
  return {
    me: async () => ({ id: "me" }),
    myPlaylistsAll: async () => playlists,
    savedTracksHead: async () => ({ total: liked.length, topAddedAt: null }),
    playlistTracks: async (id: string) => {
      const i = Number(id.slice(`${prefix}PL`.length));
      if (i === failAt) throw new Error("scripted Spotify failure");
      return [t(`${prefix}${i}`)];
    },
    savedTracks: async () => liked.map(t),
    savedTracksPage: async () => {
      const tracks = liked.map(t);
      return { tracks, total: tracks.length, topAddedAt: null, next: null };
    },
  };
}

// The totals the sync left must be the live ones, and Home's payload must carry them.
async function expectFreshTotals() {
  // The stored row also carries the accumulator's throughId (lane 71482), which readers drop.
  const left = await metaJson("alltime_stats");
  delete left.throughId;
  const payload = await metaJson("home_payload");
  expect(payload.allTime).toEqual(left);
  expect(await owner.recomputeAllTimeStats()).toEqual(left);
  return left;
}

// The first case's 10 plays hold only before the later cases add plays, so the cases keep file order (70793-3).
describe("8150-2: one library sync refreshes the totals at most once", { shuffle: false }, () => {
  it(`K=${K} changed playlists, each landing one imported song's duration`, async () => {
    for (let i = 0; i < K; i++) await importSong(`imp${i}`, `2026-06-${String(10 + i).padStart(2, "0")}`);
    const before = await owner.recomputeAllTimeStats();
    await counters();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await syncLibrary(spotify("imp", K) as any, owner);
    const w = await writes();
    console.log(`sync K=${K}: ${w}`);
    // The totals first, so a run at main (one refresh per playlist) shows they match.
    const left = await expectFreshTotals();
    console.log("alltime_stats before:", JSON.stringify(before), "after:", JSON.stringify(left));
    // 10 plays (5 full, 5 imported 45 s plays) before; the 5 imported ones are skips after.
    // Known answer: what one refresh per playlist (66e85f5) left at main.
    expect(before.plays).toBe(10);
    expect(left).toMatchObject({ plays: 5, uniqueTracks: 5, durationMs: 1_000_000 });
    expect(w).toBe("alltime_stats writes=1 home_payload writes=1");
  }, 60_000);

  it("only Liked Songs lands a duration: the sync still refreshes once", async () => {
    await importSong("likA", "2026-06-20");
    await owner.recomputeAllTimeStats();
    await counters();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await syncLibrary(spotify("likP", 1, ["likA"]) as any, owner);
    const w = await writes();
    console.log(`sync, Liked arrival only: ${w}`);
    expect(w).toBe("alltime_stats writes=1 home_payload writes=1");
    await expectFreshTotals();
  });

  it("control: a sync over changed playlists where no duration arrives writes neither", async () => {
    // Every song already has its duration in the store.
    await owner.storePlaylistTracks("seed", [t("ctl0"), t("ctl1")]);
    await owner.recomputeAllTimeStats();
    await counters();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await syncLibrary(spotify("ctl", 2) as any, owner);
    const w = await writes();
    console.log(`sync, no arrival: ${w}`);
    expect(w).toBe("alltime_stats writes=0 home_payload writes=0");
  });

  // Finding 8176-2: a later changed playlist that lands nothing must not clear the flag an
  // earlier one set, or the sync skips the refresh and leaves stale totals.
  it("playlist 0 lands a duration, playlist 1 changes but lands none: the sync still refreshes once", async () => {
    await importSong("ovr0", "2026-06-27");
    // ovr1 already has its duration in the store, so PL1's write lands none.
    await owner.storePlaylistTracks("seed-ovr", [t("ovr1")]);
    const before = await owner.recomputeAllTimeStats();
    await counters();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await syncLibrary(spotify("ovr", 2) as any, owner);
    const w = await writes();
    console.log(`sync, arrival then a changed playlist with none: ${w}`);
    expect(w).toBe("alltime_stats writes=1 home_payload writes=1");
    const left = await expectFreshTotals();
    // The imported 45 s play turned into a skip: one play fewer than before the sync.
    expect(left.plays).toBe(before.plays - 1);
  });

  it("a sync that throws after a playlist landed a duration still refreshes once", async () => {
    await importSong("brk0", "2026-06-25");
    await owner.recomputeAllTimeStats();
    await counters();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(syncLibrary(spotify("brk", 2, [], 1) as any, owner)).rejects.toThrow("scripted Spotify failure");
    const w = await writes();
    console.log(`sync throwing after one arrival: ${w}`);
    expect(w).toBe("alltime_stats writes=1 home_payload writes=1");
    await expectFreshTotals();
  });
});
