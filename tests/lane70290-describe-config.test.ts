// Lane 70290, "Describe a playlist": the static half of the invariants. Off unless configured
// (invariant 4), off in freeze (5), one file names the API and the prompt module reads nothing
// (1), the read path is on the ledger (docs/READ_QUOTA.md), and .env.example names the key
// without a value.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { describeEnabled, DESCRIBE_MODEL, MAX_TOKENS } from "@/lib/ai/anthropic";
import { systemPrompt } from "@/lib/ai/prompt";
import { LEDGER_READERS, describePlaylistRows } from "@/lib/read-costs";

const ROOT = path.resolve(__dirname, "..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");
function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

describe("70290 describeEnabled", () => {
  it("needs a key and a mode other than freeze", () => {
    expect(describeEnabled("normal", {})).toBe(false);
    expect(describeEnabled("normal", { ANTHROPIC_API_KEY: "  " })).toBe(false);
    expect(describeEnabled("freeze", { ANTHROPIC_API_KEY: "k" })).toBe(false);
    expect(describeEnabled("economy", { ANTHROPIC_API_KEY: "k" })).toBe(true);
    expect(describeEnabled("normal", { ANTHROPIC_API_KEY: "k" })).toBe(true);
  });

  it("the Playlists page renders the entry only when describeEnabled says so", () => {
    const page = read("src/app/(app)/playlists/page.tsx");
    expect(page).toMatch(/describeEnabled\(/);
    expect(page).toMatch(/<DescribePlaylist\b/);
    expect(page).toMatch(/enabled\s*\?/);
  });
});

describe("70290 the model call's boundaries", () => {
  it("src/lib/ai/anthropic.ts is the only file that names the API", () => {
    const hits = walk(path.join(ROOT, "src"))
      .filter((p) => /\.(ts|tsx)$/.test(p) && readFileSync(p, "utf8").includes("api.anthropic.com"))
      .map((p) => path.relative(ROOT, p));
    expect(hits).toEqual(["src/lib/ai/anthropic.ts"]);
  });

  it("the prompt module and the client import nothing that reads the store or Spotify", () => {
    for (const f of ["src/lib/ai/prompt.ts", "src/lib/ai/anthropic.ts", "src/lib/ai/rule.ts"]) {
      const imports = [...read(f).matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]);
      expect(imports.filter((i) => /db|spotify|session|auth/.test(i)), f).toEqual([]);
    }
  });

  it("the prompt carries today's date, the field list and invented examples only", () => {
    const p = systemPrompt("2026-12-10");
    expect(p).toContain("2026-12-10");
    for (const word of ["liked", "library", "history", "playlist", "duration", "plays", "first_played", "last_played", "unsupported"]) {
      expect(p).toContain(word);
    }
    expect(systemPrompt("2026-12-10")).toBe(p);
  });

  it("spend is bounded by named constants", () => {
    expect(MAX_TOKENS).toBeLessThanOrEqual(1024);
    expect(DESCRIBE_MODEL).toMatch(/^claude-sonnet-/);
  });
});

describe("70290 the read path is ledgered", () => {
  it("describe_playlist is a /usage line and costs a scan plus a probe per row", () => {
    expect(LEDGER_READERS).toContain("describe_playlist");
    expect(describePlaylistRows(10)).toBe(20);
  });
});

describe("70290 .env.example", () => {
  it("names ANTHROPIC_API_KEY, commented, with no value", () => {
    const env = read(".env.example");
    expect(env).toMatch(/^ANTHROPIC_API_KEY=$/m);
    const at = env.split("\n").findIndex((l) => l.startsWith("ANTHROPIC_API_KEY="));
    expect(env.split("\n")[at - 1]).toMatch(/^#/);
  });
});
