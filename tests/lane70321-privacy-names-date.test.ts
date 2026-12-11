// Finding 70291-6 (lane 70321): Describe a playlist sends Anthropic the typed words AND today's
// date in the user's time zone (prompt.ts systemPrompt: "Today is ${today} in the person's time
// zone"). /privacy has to say both, so it may not claim only the typed words go.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const PAGE = path.resolve(__dirname, "../src/app/(legal)/privacy/page.tsx");

/** The page source as prose: whitespace runs folded, &apos; as an apostrophe. */
const prose = () => readFileSync(PAGE, "utf8").replace(/&apos;/g, "'").replace(/\s+/g, " ");

describe("/privacy names what Describe a playlist sends", () => {
  it("says the typed words and today's date are sent, not only the typed words", () => {
    const t = prose();
    expect(t).toContain("Only your typed words and today's date are sent: none of your songs,");
    expect(t).not.toContain("Only your typed words are sent");
  });

  it("control: the storage sentence (finding 70291-5, Rem's call) is unchanged", () => {
    expect(prose()).toContain("Lazy Boy does not store what you type or what Anthropic sends back.");
  });
});
