// Rem's call 12, "fix whatever you can" (Dec 23, 2026; 70827-5, 70827-6): the dock's messages put
// names in curly quotes and counts with thousands separators (COMMON.md), and the another-account
// refusal Resume, Merge, Subtract and the playlist page show drops "tracks" and "Sorry, the API
// update is bad.", as does Resume's empty-playlist refusal.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { countText } from "@/lib/format";
import { leftOutNote } from "@/lib/toast-notes";
import { FORBIDDEN_PLAYLIST } from "@/lib/spotify/messages";

vi.mock("@/app/(app)/actions", () => ({}));

const read = (p: string) => readFileSync(path.join(process.cwd(), p), "utf8");

describe("call 12: the dock's wording", () => {
  it("counts carry thousands separators", async () => {
    expect(countText(1234)).toBe("1,234");
    expect(leftOutNote(1500)).toBe(", 1,500 local files or episodes left out");
    const { queueSavedText } = await import("@/app/(app)/home/dock");
    expect(queueSavedText({ name: "Road", count: 1234, partial: true })).toBe(
      "Saved the first 1,234 songs to “Road”. The rest are still in your queue.",
    );
  });

  it("no dock message wraps a name in straight quotes", () => {
    expect(read("src/app/(app)/home/dock.tsx")).not.toMatch(/"\$\{/);
  });

  it("the another-account refusal drops the apology and the word tracks", () => {
    expect(FORBIDDEN_PLAYLIST).not.toMatch(/sorry|API update|tracks/i);
    expect(read("src/app/(app)/actions.ts")).not.toContain("no playable tracks");
  });
});
