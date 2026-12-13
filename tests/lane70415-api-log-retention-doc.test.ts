// Lane 70415, finding 70415-1 (doc drift): /usage's comment above "Spotify traffic, by source"
// says "A week of raw rows sits in api_log for deeper digging", while db.ts keeps 30 days
// (API_LOG_TTL_MS, :3507, and its comment: "a 7-day TTL was quietly deleting that history").
// The control pins the code fact; the docs case holds the page comment to it.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "..");
const read = (p: string) => readFileSync(path.join(root, p), "utf8");
const flat = (s: string) => s.replace(/\s+/g, " ");
const db = read("src/lib/db.ts");
const usagePage = flat(read("src/app/(app)/usage/page.tsx"));

describe("70415-1: the api_log retention the /usage comment states", () => {
  it("control: api_log keeps 30 days", () => {
    expect(db).toContain("const API_LOG_TTL_MS = 30 * 24 * 60 * 60 * 1000;");
  });

  it("docs: the page comment does not say a week of rows sits in api_log", () => {
    expect(usagePage).not.toMatch(/A week of raw rows sits in api_log/);
    // Lane 70605, finding 70505-1: the old phrase alone lets any other wrong age pass.
    expect(usagePage).toMatch(/Thirty days of raw rows sit in api_log/);
  });
});
