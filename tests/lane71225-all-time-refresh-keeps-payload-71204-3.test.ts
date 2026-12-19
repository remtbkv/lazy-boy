// Lane 71225, finding 71204-3: once the history payload has landed, a click on All time shows
// the list grouped out of it (lane 71031), but each refresh while All time stayed selected asked
// the server for its All time list (getAllTimePlays, on the slow marker, up to 10 min behind the
// payload the refresh patches) and put that on screen. refreshWant is den-home's `want`: what the
// refresh asks the server rows for. shownRows is what the table shows for the selected view.
import { describe, expect, it } from "vitest";
import type { TrackStats } from "@/lib/db";
import * as memoryRows from "@/app/(app)/home/memory-rows";

const row = (name: string, plays: number): TrackStats => ({
  id: name, name, artist: "A", uri: "", album: null, albumImage: null, durationMs: null,
  plays, lastPlayed: "2026-12-10T12:00:00.000Z", firstPlayed: "2026-12-01T12:00:00.000Z",
  source: null,
});

// The payload's list holds a play the slow-marker server list does not have yet.
const payloadAllTime = [row("Alpha", 4), row("Beta", 2)];
const serverAllTime = [row("Alpha", 3), row("Beta", 2)];
const LATEST = "2026-12-10";

describe("refresh with All time selected", () => {
  it("keeps the payload's list once the payload has landed: no server rows asked for or shown", () => {
    expect(memoryRows.refreshWant("all", LATEST, false, true)).toBeNull();
    // A server list already in `tracks` (a refresh that set out before the payload landed)
    // does not replace it either.
    expect(memoryRows.shownRows("all", payloadAllTime, serverAllTime)).toBe(payloadAllTime);
  });

  it("re-renders from the patched payload's list", () => {
    const patched = [row("Alpha", 5), row("Beta", 2)];
    expect(memoryRows.shownRows("all", patched, payloadAllTime)).toBe(patched);
  });

  it("still takes the server's rows before the payload lands", () => {
    expect(memoryRows.refreshWant("all", LATEST, false, false)).toBe("all");
    expect(memoryRows.shownRows("all", null, serverAllTime)).toBe(serverAllTime);
  });
});

describe("the other views are unchanged", () => {
  it("the newest day, following latest, still asks for latest and shows the refreshed rows", () => {
    const today = [row("Gamma", 1)];
    expect(memoryRows.refreshWant(LATEST, LATEST, false, true)).toBe("latest");
    expect(memoryRows.refreshWant(LATEST, LATEST, false, false)).toBe("latest");
    expect(memoryRows.shownRows(LATEST, payloadAllTime, today)).toBe(today);
  });

  it("an older day answered from memory asks for nothing and keeps its rows", () => {
    const past = [row("Delta", 2)];
    expect(memoryRows.refreshWant("2026-12-08", LATEST, false, true)).toBeNull();
    expect(memoryRows.shownRows("2026-12-08", payloadAllTime, past)).toBe(past);
  });

  it("a search asks for no rows, All time included", () => {
    expect(memoryRows.refreshWant("all", LATEST, true, false)).toBeNull();
    expect(memoryRows.refreshWant(LATEST, LATEST, true, true)).toBeNull();
  });

  it("an empty day strip follows the latest, so a new store's first plays reach the rows (71740 A2)", () => {
    expect(memoryRows.refreshWant("2026-12-08", null, false, false)).toBe("latest");
  });
});
