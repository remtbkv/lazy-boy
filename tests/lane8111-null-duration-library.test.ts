// Lane 8111, finding 8095-1, the library half: an imported song's duration can also land
// through the library scan (storePlaylistTracks, storeSavedTracks), with no new play of it.
// Its imported play must be re-ruled then too. Known answer: a 200 s song filed 45 s after the
// previous play's end ran 22.5% of it, a skip (SKIP_FRACTION 0.4). A song whose duration was
// already known keeps its verdict untouched (control).
import { describe, expect, it } from "vitest";
import { isSkip } from "@/lib/skip-rule";
import { ownerStore } from "./owner-store";
import { exportRow, play, q, runScript, skippedAt, writeExport } from "./lane8111-helpers";

const owner = ownerStore();
const D = "2026-07-08";
const track = (id: string, durationMs: number) => ({
  id,
  artist: "Artist",
  title: `Song ${id}`,
  uri: `spotify:track:${id}`,
  album: "Album",
  albumImage: null,
  durationMs,
});

async function importedPlay(id: string, day: string) {
  await owner.recordPlays([play(`p0${id}`, `${day}T10:00:00.000Z`, 200_000)]);
  const dir = writeExport(id, [exportRow(id, `${day}T10:00:45Z`, 45_000)]);
  expect(runScript("import-extended-history.mjs", [dir, "--window", `${day}T09:00:00Z/${day}T12:00:00Z`]).out).toContain(
    "1 inserted",
  );
  // The next tick lands another play and rules the pending verdicts from a NULL duration.
  await owner.recordPlays([play(`q${id}`, `${day}T12:30:00.000Z`, 200_000)]);
  expect(await skippedAt(`${day}T10:00:45.000Z`, id)).toBe(0);
}

describe("8095-1: the library scan's duration re-rules an imported play", () => {
  it("storePlaylistTracks", async () => {
    await importedPlay("pl", D);
    await owner.storePlaylistTracks("P1", [track("pl", 200_000)]);
    expect((await q("SELECT duration_ms AS d FROM tracks WHERE id = 'pl'"))[0].d).toBe(200_000);
    expect(isSkip(`${D}T10:00:00.000Z`, `${D}T10:00:45.000Z`, 200_000)).toBe(1);
    expect(await skippedAt(`${D}T10:00:45.000Z`, "pl")).toBe(1);
  });

  it("storeSavedTracks", async () => {
    const day = "2026-07-09";
    await importedPlay("lk", day);
    await owner.storeSavedTracks([track("lk", 200_000)]);
    expect(await skippedAt(`${day}T10:00:45.000Z`, "lk")).toBe(1);
  });

  it("leaves a known-duration song's verdicts alone (control)", async () => {
    const day = "2026-07-10";
    await owner.recordPlays([
      play("a", `${day}T10:00:00.000Z`, 200_000),
      play("b", `${day}T10:00:45.000Z`, 200_000),
    ]);
    expect(await skippedAt(`${day}T10:00:45.000Z`, "b")).toBe(1);
    // Plant a wrong verdict: a re-open of b's plays would correct it, so it staying wrong
    // proves a track write that keeps a known duration re-opens nothing. (Lane 71492, Codex review
    // item 4: the write here was 200 s to 210 s, a known-to-known change, which now re-opens and
    // corrects it; lane71492-p2-write-path-races.test.ts pins that. The write keeps 200 s now.)
    await q("UPDATE plays SET skipped = 0 WHERE track_id = 'b'");
    await owner.storePlaylistTracks("P2", [track("b", 200_000)]);
    expect(await skippedAt(`${day}T10:00:45.000Z`, "b")).toBe(0);
  });
});
