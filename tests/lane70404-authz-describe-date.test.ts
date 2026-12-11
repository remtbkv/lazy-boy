// Lane 70404: docs/multi-user/AUTHZ.md (generated from tests/isolation/authz-registry.ts) says the
// Describe route "sends only the typed text to Anthropic". The request also carries today's date in
// the user's zone (prompt.ts, "Today is ... in the person's time zone"), which /privacy already says
// since finding 70291-6 (lane 70321). The registry line and the map it generates should say it too.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { systemPrompt } from "@/lib/ai/prompt";

const ROOT = path.resolve(__dirname, "..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");

describe("70404 AUTHZ names what the Describe route sends", () => {
  it("the prompt does carry the date (the premise)", () => {
    expect(systemPrompt("2031-02-03")).toContain("2031-02-03");
  });

  it("the registry's and the map's line for the route name the date with the typed text", () => {
    const registry = read("tests/isolation/authz-registry.ts");
    const at = registry.indexOf('id: "POST /api/playlists/describe"');
    const does = registry.slice(at).match(/does: "([^"]*)"/)?.[1] ?? "";
    expect(does).toMatch(/typed text/);
    expect(does).toMatch(/date/);

    const map = read("docs/multi-user/AUTHZ.md");
    const sec = map.slice(map.indexOf("### POST /api/playlists/describe"));
    const line = sec.split("\n").find((l) => l.startsWith("- Does, when allowed:")) ?? "";
    expect(line).toMatch(/date/);
  });
});
