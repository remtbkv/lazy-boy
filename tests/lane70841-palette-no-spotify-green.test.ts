// Lane 70841 (finding 70791-1). Commit 7a1c1f09 replaced Spotify green with the amber accent
// (Developer Policy, Visual Differentiation, effective Jan 7, 2027: no Spotify-like color scheme;
// docs/CONVENTIONS.md), but no test pinned it: a mutant putting back globals.css's
// `--primary: #1db954;`, den.css's `rgba(29, 185, 84, 0.9)` pulse and track-list.tsx's
// `text-[#1db954]` passed every test that reads those files. This file scans src/ and public/
// for Spotify's greens and pins the amber primary. The dated rows under docs/design/directions
// are history and stay out of the scan.
//
// No store, fetch or Spotify: it reads files with node:fs.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..");
const SCAN_DIRS = ["src", "public"];
const BINARY_EXT = new Set([
  ".ico", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".bmp",
  ".woff", ".woff2", ".ttf", ".otf", ".eot", ".mp3", ".mp4", ".webm", ".pdf", ".zip",
]);
// Spotify's brand green, its hover shade, its dark shade, and the brand green as rgb() or rgba(),
// comma or space syntax (finding 70845-1).
const GREEN = /#1db954|#1ed760|#15833c|rgba?\(\s*29[\s,_]+185[\s,_]+84\b/i;

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    return e.isFile() && !BINARY_EXT.has(path.extname(e.name).toLowerCase()) ? [p] : [];
  });
}

describe("70841 the app carries no Spotify green", () => {
  it("no file in src/ or public/ names Spotify's green (finding 70791-1)", () => {
    const files = SCAN_DIRS.flatMap((d) => walk(path.join(ROOT, d)));
    expect(files.length).toBeGreaterThan(50);
    const hits: string[] = [];
    for (const f of files) {
      readFileSync(f, "utf8")
        .split("\n")
        .forEach((l, i) => {
          if (GREEN.test(l)) hits.push(`${path.relative(ROOT, f)}:${i + 1}: ${l.trim()}`);
        });
    }
    expect(hits).toEqual([]);
  });

  it("globals.css's primary is the amber accent", () => {
    const css = readFileSync(path.join(ROOT, "src/app/globals.css"), "utf8");
    expect(css).toMatch(/--primary:\s*#f0a63c\s*;/i);
  });
});
