import { describe, expect, it } from "vitest";

import * as nowPlayingPoll from "@/lib/now-playing-poll";
import * as readCosts from "@/lib/read-costs";
import * as searchCache from "@/lib/search-cache";

// Findings 70528-3, -4 and -5 (decided by lane 71590, DECIDED.md Q78): the read-costs names
// with no caller are gone, src reads the search cache through readStoredCopy only, and the
// empty poll suppression lives in tests/now-playing-screen.test.ts.
describe("lane 71537: unused and test-only exports removed", () => {
  it("read-costs no longer exports playlistGridRows or LEDGER_WRITE_ROWS (70528-3)", () => {
    expect(Object.keys(readCosts)).not.toContain("playlistGridRows");
    expect(Object.keys(readCosts)).not.toContain("LEDGER_WRITE_ROWS");
    expect(Object.keys(readCosts)).not.toContain("describePlaylistWorstRows");
  });

  it("search-cache exports readStoredCopy and not readStored (70528-4)", () => {
    expect(Object.keys(searchCache)).not.toContain("readStored");
    expect(typeof searchCache.readStoredCopy).toBe("function");
  });

  it("now-playing-poll no longer exports NO_SUPPRESSION (70528-5)", () => {
    expect(Object.keys(nowPlayingPoll)).not.toContain("NO_SUPPRESSION");
    expect(typeof nowPlayingPoll.suppress).toBe("function");
  });
});
