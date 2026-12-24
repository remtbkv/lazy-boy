// Rem's call 11 A (Dec 23, 2026; 71275-2): the toast stays a neutral pill, and the code no longer
// calls it Spotify's style (Developer Policy, effective Jan 7, 2027: no Spotify look-alike).
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(path.join(process.cwd(), p), "utf8");

describe("toast comments (call 11 A)", () => {
  it.each(["src/app/layout.tsx", "src/app/globals.css"])("%s never calls the toast Spotify-style", (file) => {
    expect(read(file)).not.toMatch(/spotify[- ]style/i);
  });
});
