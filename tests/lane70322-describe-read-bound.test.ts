// Lane 70322, finding 70291-8: "Describe a playlist" reads each named playlist and Liked Songs whole
// (describe-run.ts storeLoaders, db.ts getPlaylistTracks / getLikedForDescribe, no LIMIT), so its
// per-preview read cost grows with the user's sizes. read-costs.ts used to state "≤ ~13K a preview at
// its worst"; these pin the bound the code has.
import { describe, expect, it } from "vitest";
import { MAX_DURATION_PROBE } from "@/lib/ai/describe-run";
import { MAX_LIMIT, MAX_NAMED_PLAYLISTS, DESCRIBE_DAILY_CAP } from "@/lib/ai/rule";
import { DESCRIBE_PROBE_MAX_IDENTITIES, describePlaylistRows, describePlaylistWorstRows } from "@/lib/read-costs";

describe("70322 Describe a playlist's worst preview grows with the user's sizes", () => {
  it("four 5,000-song playlists and 2,000 Liked Songs model 49K a preview, 980K a user a day", () => {
    const worst = describePlaylistWorstRows(MAX_NAMED_PLAYLISTS * 5_000, 2_000);
    expect(worst).toBe(49_000);
    expect(worst * DESCRIBE_DAILY_CAP).toBe(980_000);
  });

  it("control: the lane's own sizes (four 500-song playlists, 2,000 Liked Songs) model 13K", () => {
    expect(describePlaylistWorstRows(MAX_NAMED_PLAYLISTS * 500, 2_000)).toBe(13_000);
  });

  it("control: the probe's identities are the length cap plus the uri cap, charged like every other row", () => {
    expect(DESCRIBE_PROBE_MAX_IDENTITIES).toBe(MAX_DURATION_PROBE + MAX_LIMIT);
    expect(describePlaylistRows(DESCRIBE_PROBE_MAX_IDENTITIES)).toBe(5_000);
  });
});
