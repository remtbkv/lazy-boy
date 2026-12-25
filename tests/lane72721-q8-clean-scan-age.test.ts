// Rem's call 8 A (Dec 23, 2026; 7994-1, 71013-1): Clean checks against the last library scan and keeps
// matching songs only (membership, not order), and its message says how old that scan is, "checked
// against your library as of 12 min ago", so the user can judge whether something newer is missing.
// cleanPhase1 returns the scan's time it checked against (library_synced_at), startCleanAction passes
// it on, and the dock's toast ends with the age.
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { cleanPhase1 } from "@/lib/clean/run";
import { scanNote } from "@/lib/toast-notes";
import type { Track } from "@/lib/spotify/types";
import { ownerStore } from "./owner-store";
import { resetStore } from "./adversarial/helpers";
import { copy } from "./copy-text";

type Spotify = Parameters<typeof cleanPhase1>[0];

const track = (id: string): Track => ({
  id,
  title: `song ${id}`,
  artist: "artist",
  uri: `spotify:track:${id}`,
  album: undefined,
  albumImage: null,
  durationMs: 200_000,
});

function fakeSpotify(): Spotify {
  return {
    playlist: async () => ({ id: "pl-1", name: "mine", snapshot: "s1" }),
    playlistTracksCounted: async () => ({ tracks: [track("a"), track("b")], leftOut: 0 }),
    createPlaylist: async () => "new-pl",
    addItems: async () => undefined,
  } as unknown as Spotify;
}

beforeEach(async () => {
  await resetStore();
});

describe("call 8: Clean names the age of the scan it checked against", () => {
  it("scanNote words the age", () => {
    const at = Date.parse("2026-12-23T20:00:00Z");
    const iso = (minAgo: number) => new Date(at - minAgo * 60_000).toISOString();
    expect(scanNote(iso(12), at)).toBe(copy("HM31", { age: copy("HM33", { n: 12 }) }));
    expect(scanNote(iso(0), at)).toBe(copy("HM31", { age: copy("HM32") }));
    expect(scanNote(iso(150), at)).toBe(copy("HM31", { age: copy("HM34", { n: 2 }) }));
    expect(scanNote(iso(3 * 1440), at)).toBe(copy("HM31", { age: copy("HM36", { n: 3 }) }));
    expect(scanNote(undefined, at)).toBe("");
  });

  it("cleanPhase1 returns the scan time it checked against", async () => {
    await ownerStore().setLibrarySyncedAt();
    const stamped = await ownerStore().getLibrarySyncedAt();
    const { result } = await cleanPhase1(fakeSpotify(), ownerStore(), "pl-1", false);
    expect(stamped).toBeTruthy();
    expect(result.scannedAt).toBe(stamped);
  });

  it("the action passes the time on and the dock's Clean toast ends with the age", () => {
    const actions = readFileSync(path.join(process.cwd(), "src/app/(app)/actions.ts"), "utf8");
    expect(actions.match(/scannedAt: result\.scannedAt/g)?.length).toBe(2);
    const dock = readFileSync(path.join(process.cwd(), "src/app/(app)/home/dock.tsx"), "utf8");
    expect(dock.match(/\bscanNote\(r\.scannedAt\)/g)?.length).toBe(2);
  });
});
