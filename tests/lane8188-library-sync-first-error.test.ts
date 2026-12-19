// Lane 8188 (finding 8176-1, from lane 8176's probe): when the library sync throws after a playlist
// landed a duration, the deferred totals refresh still runs, and if that refresh throws too, the
// caller sees the sync's own error. The cron tick turns only a SpotifyError 429 into
// {ok:true, skipped:"rate-limited"} (src/app/api/cron/sync/route.ts), so a masked 429 answered 500.
import { describe, expect, it, vi } from "vitest";
import { syncLibrary } from "@/lib/sync/library";
import { SpotifyError } from "@/lib/spotify";
import { ownerStore } from "./owner-store";
import { exportRow, play, runScript, writeExport } from "./lane8111-helpers";

const owner = ownerStore();
const t = (id: string) => ({
  id, artist: "Artist", title: `Song ${id}`, uri: `spotify:track:${id}`, album: "Album", albumImage: null, durationMs: 200_000,
});

async function importSong(id: string, day: string) {
  await owner.recordPlays([play(`pre-${id}`, `${day}T10:00:00.000Z`, 200_000)]);
  const dir = writeExport(id, [exportRow(id, `${day}T10:00:45Z`, 45_000)]);
  expect(runScript("import-extended-history.mjs", [dir, "--window", `${day}T09:00:00Z/${day}T12:00:00Z`]).out).toContain(
    "1 inserted",
  );
}

// Playlist PL<i> of `prefix` holds the one song `<prefix><i>`; with `rateLimited`, PL1 answers 429.
function spotify(prefix: string, n: number, rateLimited: boolean) {
  const playlists = Array.from({ length: n }, (_, i) => ({
    id: `${prefix}PL${i}`, name: `${prefix}PL${i}`, ownerId: "me", image: null, trackCount: 1, snapshot: `${prefix}s${i}`,
  }));
  return {
    me: async () => ({ id: "me" }),
    myPlaylistsAll: async () => playlists,
    savedTracksHead: async () => ({ total: 0, topAddedAt: null }),
    playlistTracks: async (id: string) => {
      const i = Number(id.slice(`${prefix}PL`.length));
      if (rateLimited && i === 1) throw new SpotifyError(429, "rate limited");
      return [t(`${prefix}${i}`)];
    },
    savedTracks: async () => [],
    savedTracksPage: async () => {
      const tracks = [];
      return { tracks, total: tracks.length, topAddedAt: null, next: null };
    },
  };
}

// The owner's store with a refresh that counts its calls and throws. The store object is frozen,
// so a spread copy.
function storeWithFailingRefresh() {
  const s = {
    calls: 0,
    store: {
      ...owner,
      refreshAfterDurationArrivals: async () => {
        s.calls++;
        throw new Error("store blip in refresh");
      },
    },
  };
  return s;
}

const describeErr = (e: unknown) => (e instanceof SpotifyError ? `SpotifyError ${e.status}` : String(e));

describe("8176-1: a failing deferred refresh keeps the library sync's own error", () => {
  it("PL0 lands a duration, PL1 answers 429, the refresh throws: the caller sees the 429", async () => {
    await importSong("fe0", "2026-05-12");
    const s = storeWithFailingRefresh();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    let err: unknown;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await syncLibrary(spotify("fe", 2, true) as any, s.store).catch((e) => { err = e; });
    const logs = logged.mock.calls.map((c) => c.map(String).join(" "));
    logged.mockRestore();
    console.log("rejection:", describeErr(err), "refresh calls:", s.calls);
    expect(describeErr(err)).toBe("SpotifyError 429");
    // The arrival still gets its one refresh attempt, and its failure is logged, not dropped.
    expect(s.calls).toBe(1);
    expect(logs.some((l) => l.includes("store blip in refresh"))).toBe(true);
  });

  it("kept: a sync that succeeded rejects with the refresh's own error", async () => {
    await importSong("ok0", "2026-05-14");
    const s = storeWithFailingRefresh();
    let err: unknown;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await syncLibrary(spotify("ok", 1, false) as any, s.store).catch((e) => { err = e; });
    console.log("rejection:", describeErr(err), "refresh calls:", s.calls);
    expect(describeErr(err)).toBe("Error: store blip in refresh");
    expect(s.calls).toBe(1);
  });

  it("kept: a sync that lands no duration calls no refresh, whether it succeeds or hits 429", async () => {
    // Every song already has its duration in the store.
    await owner.storePlaylistTracks("seed8188", [t("nd0"), t("nd1"), t("nr0"), t("nr1")]);
    const ok = storeWithFailingRefresh();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await syncLibrary(spotify("nd", 2, false) as any, ok.store);
    expect(ok.calls).toBe(0);
    const rl = storeWithFailingRefresh();
    let err: unknown;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await syncLibrary(spotify("nr", 2, true) as any, rl.store).catch((e) => { err = e; });
    expect(describeErr(err)).toBe("SpotifyError 429");
    expect(rl.calls).toBe(0);
  });
});
