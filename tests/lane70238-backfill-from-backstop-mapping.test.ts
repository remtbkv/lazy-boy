// Lane 70238, finding 70209-4: backfill-from-backstop.mjs carries its own copy of normTrack()
// (src/lib/spotify/resources.ts) and its own play mapping, and the existing import tests leave
// each part open (lane 70209's hand mutants B1-B4, B6-B9 passed every test). Each case runs the
// real script as a child process against this file's throwaway store (tests/setup.ts) through
// the lane 8095 helpers; no store URL, token or network.
import { beforeAll, describe, expect, it } from "vitest";
import { ownerStore } from "./owner-store";
import { play, q, runScript, writeDump } from "./lane8112-helpers";

const owner = ownerStore();
const backfill = (dump: string) => runScript("backfill-from-backstop.mjs", [dump]).out;

/** A recently-played item as the backstop recorder stores it, with `over` laid on the track. */
const item = (over: Record<string, unknown>, playedAt: string, context: unknown = null) =>
  JSON.stringify({
    played_at: playedAt,
    track: {
      type: "track",
      duration_ms: 200_000,
      artists: [{ name: "Artist" }],
      album: { name: "Album", images: [] },
      ...over,
    },
    context,
  });

const writeSeq = async () => (await q("SELECT value FROM meta WHERE key = 'write_seq'"))[0]?.value;

describe("backfill-from-backstop mapping (lane 70238, finding 70209-4)", () => {
  // The store's schema is created by the app's first write; the scripts never create it.
  beforeAll(async () => {
    await owner.recordPlays([play("seed", "2026-08-01T09:00:00.000Z")]);
  });

  it("control: a plain item becomes one track row and one play", async () => {
    const dump = writeDump("b70238-ctl.jsonl", [
      item({ id: "ctl", name: "Plain", uri: "spotify:track:ctl" }, "2026-08-02T10:00:00.000Z"),
    ]);
    expect(backfill(dump)).toContain("1 inserted");
    expect(await q("SELECT name, artist, uri, album, album_image FROM tracks WHERE id = 'ctl'")).toEqual([
      { name: "Plain", artist: "Artist", uri: "spotify:track:ctl", album: "Album", album_image: null },
    ]);
    expect(await q("SELECT played_at FROM plays WHERE track_id = 'ctl'")).toEqual([
      { played_at: "2026-08-02T10:00:00.000Z" },
    ]);
  });

  it("skips a local file and a podcast episode (no track row, no play)", async () => {
    const D = "2026-08-03";
    const dump = writeDump("b70238-skip.jsonl", [
      item({ id: "loc", name: "Local", uri: "spotify:local:x", is_local: true }, `${D}T10:00:00.000Z`),
      item({ id: "ep", name: "Episode", uri: "spotify:episode:ep", type: "episode" }, `${D}T10:05:00.000Z`),
    ]);
    expect(backfill(dump)).toContain("0 inserted");
    expect(await q("SELECT id FROM tracks WHERE id IN ('loc', 'ep')")).toEqual([]);
    expect(await q("SELECT track_id FROM plays WHERE track_id IN ('loc', 'ep')")).toEqual([]);
  });

  it("stores the first artist, the 300 px cover and the track's duration", async () => {
    // A NULL duration_ms rules the play not skipped with up to 10 min listened (finding 8095-1).
    const dump = writeDump("b70238-rich.jsonl", [
      item(
        {
          id: "rich",
          name: "Rich",
          uri: "spotify:track:rich",
          duration_ms: 234_000,
          artists: [{ name: "First" }, { name: "Second" }],
          album: { name: "LP", images: [{ url: "img640" }, { url: "img300" }, { url: "img64" }] },
        },
        "2026-08-04T10:00:00.000Z",
      ),
    ]);
    expect(backfill(dump)).toContain("1 inserted");
    expect(await q("SELECT artist, album_image, duration_ms FROM tracks WHERE id = 'rich'")).toEqual([
      { artist: "First", album_image: "img300", duration_ms: 234_000 },
    ]);
  });

  it("counts an item repeated in the dump once", async () => {
    const at = "2026-08-05T10:00:00.000Z";
    const dup = item({ id: "dup", name: "Dup", uri: "spotify:track:dup" }, at);
    expect(backfill(writeDump("b70238-dup.jsonl", [dup, dup]))).toContain("1 inserted");
    expect(await q("SELECT COUNT(*) AS n FROM plays WHERE track_id = 'dup'")).toEqual([{ n: 1 }]);
  });

  it("keeps the play's context type and uri", async () => {
    const dump = writeDump("b70238-ctx.jsonl", [
      item({ id: "ctx", name: "Ctx", uri: "spotify:track:ctx" }, "2026-08-06T10:00:00.000Z", {
        type: "playlist",
        uri: "spotify:playlist:plr",
      }),
    ]);
    expect(backfill(dump)).toContain("1 inserted");
    expect(await q("SELECT context_type, context_uri FROM plays WHERE track_id = 'ctx'")).toEqual([
      { context_type: "playlist", context_uri: "spotify:playlist:plr" },
    ]);
  });

  it("writes nothing when every item is already stored (write_seq stays)", async () => {
    const dump = writeDump("b70238-noop.jsonl", [
      item({ id: "noop", name: "Noop", uri: "spotify:track:noop" }, "2026-08-07T10:00:00.000Z"),
    ]);
    expect(backfill(dump)).toContain("1 inserted");
    const seq = await writeSeq();
    expect(seq).toBeDefined();
    expect(backfill(dump)).toContain("0 inserted");
    expect(await writeSeq()).toBe(seq);
  });
});
