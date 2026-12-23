// Lane 8133 (review of 52722c5): when an imported song's duration lands through
// storePlaylistTracks outside the library sync (the playlist page, the tracks route, actions.ts,
// clean/run.ts), its play is re-ruled a skip, and the cached all-time totals must stop counting
// it. Known answer: plays p0 (10:00:00), x (imported, 10:00:45, 200 s song: 45 s ran = 22.5%, a
// skip once the duration is known) and q (12:30:00). Live totals after the re-rule: 2 plays.
// Lane 8143 (finding 8133-1) adds: Home's payload follows the totals, and a track write that
// lands no new duration leaves the cached totals and the payload untouched (control).
import { describe, expect, it } from "vitest";
import { ownerStore } from "./owner-store";
import { exportRow, play, q, runScript, skippedAt, verifyLine, writeExport } from "./lane8111-helpers";

const owner = ownerStore();
const D = "2026-07-08";

const metaValue = async (key: string) =>
  (await q("SELECT value FROM meta WHERE key = ?", [key]))[0]?.value as string | undefined;

// The first case's 3 plays hold only before the later cases add plays, so the cases keep file order (70793-3).
describe("8133: a duration landing outside the library sync", { shuffle: false }, () => {
  it("leaves no stale all-time totals once the verdict flips", async () => {
    await owner.recordPlays([play("p0", `${D}T10:00:00.000Z`, 200_000)]);
    const dir = writeExport("x", [exportRow("x", `${D}T10:00:45Z`, 45_000)]);
    expect(runScript("import-extended-history.mjs", [dir, "--window", `${D}T09:00:00Z/${D}T12:00:00Z`]).out).toContain(
      "1 inserted",
    );
    await owner.recordPlays([play("q", `${D}T12:30:00.000Z`, 200_000)]);
    expect(await skippedAt(`${D}T10:00:45.000Z`, "x")).toBe(0);
    // Home's next load (or the daily heal) caches the totals: 3 plays, none skipped.
    await owner.recomputeAllTimeStats();
    const before = JSON.parse(String((await q("SELECT value FROM meta WHERE key = 'alltime_stats'"))[0].value));
    console.log("alltime_stats before the duration lands:", JSON.stringify(before));
    expect(before.plays).toBe(3);

    // Rem opens a playlist holding the song: the playlist page stores its tracks.
    await owner.storePlaylistTracks("P1", [
      { id: "x", artist: "Artist", title: "Song x", uri: "spotify:track:x", album: "Album", albumImage: null, durationMs: 200_000 },
    ]);
    const after = await skippedAt(`${D}T10:00:45.000Z`, "x");
    console.log("x skipped after the duration lands:", after);
    const cached = JSON.parse(String((await q("SELECT value FROM meta WHERE key = 'alltime_stats'"))[0].value));
    console.log("alltime_stats after the duration lands:", JSON.stringify(cached));
    const v = runScript("verify-derived.mjs", [], { db: false });
    console.log(verifyLine(v.out, "alltime_stats"));
    console.log(verifyLine(v.out, "skipped"));
    expect(after).toBe(1);
    expect(cached.plays).toBe(2);
  }, 60_000);

  it("Home's payload carries the refreshed totals", async () => {
    // Runs on the first case's store: one more imported song, y, on its own day.
    const D2 = "2026-07-09";
    await owner.recordPlays([play("p1", `${D2}T10:00:00.000Z`, 200_000)]);
    const dir = writeExport("y", [exportRow("y", `${D2}T10:00:45Z`, 45_000)]);
    expect(runScript("import-extended-history.mjs", [dir, "--window", `${D2}T09:00:00Z/${D2}T12:00:00Z`]).out).toContain(
      "1 inserted",
    );
    await owner.recordPlays([play("r", `${D2}T12:30:00.000Z`, 200_000)]);
    await owner.recomputeAllTimeStats();
    const built = await owner.rebuildHomePayload();
    console.log("home_payload allTime before:", JSON.stringify(built.allTime));

    await owner.storeSavedTracks([
      { id: "y", artist: "Artist", title: "Song y", uri: "spotify:track:y", album: "Album", albumImage: null, durationMs: 200_000 },
    ]);
    expect(await skippedAt(`${D2}T10:00:45.000Z`, "y")).toBe(1);
    // The stored row also carries the accumulator's throughId (lane 71482), which readers drop.
    const cached = JSON.parse(String(await metaValue("alltime_stats")));
    delete cached.throughId;
    const payload = await owner.getHomePayload();
    console.log("home_payload allTime after:", JSON.stringify(payload?.allTime));
    expect(cached.plays).toBe(built.allTime.plays - 1);
    expect(payload?.allTime).toEqual(cached);
  });

  it("recordPlays that inserts no play but lands a duration refreshes them too", async () => {
    const D3 = "2026-07-11";
    await owner.recordPlays([play("p2", `${D3}T10:00:00.000Z`, 200_000)]);
    const dir = writeExport("z", [exportRow("z", `${D3}T10:00:45Z`, 45_000)]);
    expect(runScript("import-extended-history.mjs", [dir, "--window", `${D3}T09:00:00Z/${D3}T12:00:00Z`]).out).toContain(
      "1 inserted",
    );
    await owner.recordPlays([play("s", `${D3}T12:30:00.000Z`, 200_000)]);
    const before = await owner.recomputeAllTimeStats();
    await owner.rebuildHomePayload();
    // recently-played hands back the imported play itself, now with its duration: no insert.
    expect(await owner.recordPlays([play("z", `${D3}T10:00:45.000Z`, 200_000)])).toBe(0);
    expect(await skippedAt(`${D3}T10:00:45.000Z`, "z")).toBe(1);
    // The stored row also carries the accumulator's throughId (lane 71482), which readers drop.
    const cached = JSON.parse(String(await metaValue("alltime_stats")));
    delete cached.throughId;
    expect(cached.plays).toBe(before.plays - 1);
    expect((await owner.getHomePayload())?.allTime).toEqual(cached);
  });

  it("control: a track write that lands no new duration refreshes nothing", async () => {
    // k's duration is known from its own play; n is new to the store.
    await owner.recordPlays([play("k", "2026-07-10T10:00:00.000Z", 200_000)]);
    // Sentinels no recompute or rebuild would write.
    await q("INSERT INTO meta (key, value) VALUES ('alltime_stats', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [
      JSON.stringify({ plays: 999, uniqueTracks: 999, durationMs: 1, since: null }),
    ]);
    await q("INSERT INTO meta (key, value) VALUES ('home_payload', 'sentinel') ON CONFLICT(key) DO UPDATE SET value = excluded.value");
    const t = (id: string, durationMs: number) => ({
      id, artist: "Artist", title: `Song ${id}`, uri: `spotify:track:${id}`, album: "Album", albumImage: null, durationMs,
    });
    // Writes of k that keep its duration and a new track: none changes a duration. (Lane 71492, Codex
    // review item 4: a known-to-known change, 200 s to 210 s here before, now re-rules k's plays and
    // refreshes, as lane71492-p2-write-path-races.test.ts pins, so this control keeps k at 200 s.)
    await owner.storePlaylistTracks("P2", [t("k", 200_000), t("n", 180_000)]);
    await owner.storeSavedTracks([t("k", 200_000), t("n", 180_000)]);
    await owner.recordPlays([play("k", "2026-07-10T10:00:00.000Z", 200_000)]);
    expect((await q("SELECT duration_ms AS d FROM tracks WHERE id = 'k'"))[0].d).toBe(200_000);
    expect(JSON.parse(String(await metaValue("alltime_stats"))).plays).toBe(999);
    expect(await metaValue("home_payload")).toBe("sentinel");
  });
});
