import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Rem, Dec 22 and Dec 23, 2026: no Spotify logo in the app header ("You don't need that there").
describe("Dec 23: the app header carries no Spotify logo", () => {
  it("chrome.tsx renders neither the logo nor the icon", () => {
    const src = readFileSync(path.join(__dirname, "..", "src/app/(app)/chrome.tsx"), "utf8");
    expect(src).not.toMatch(/SPOTIFY_LOGO_SRC|SPOTIFY_ICON_SRC|data-spotify-attribution/);
  });
});
