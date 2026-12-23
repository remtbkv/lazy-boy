// Lane 8318, finding 8318-2 (review of lane 8314's 86c057e, finding 7909-4).
// 86c057e removed FEATURES.md's claim that Save queue reads GET /v1/me/player/queue; ROADMAP.md
// repeats the same claim and was left. Save queue reads no queue endpoint: resources.ts has no
// GET of /me/player/queue (it only POSTs to it to add a track), and service.ts's saveQueue walks.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repo = (rel: string) => fs.readFileSync(path.resolve(__dirname, "..", rel), "utf8");

describe("8318-2: no doc says Save queue uses the real queue endpoint", () => {
  it("resources.ts never GETs /me/player/queue, and no doc under docs/ claims Save queue does", () => {
    const res = repo("src/lib/spotify/resources.ts");
    expect(res).not.toMatch(/get[^(]*\(\s*[`"']\/me\/player\/queue/);
    const claim = /real `?GET \/v1\/me\/player\/queue`? endpoint|we use the real endpoint/;
    const hits: string[] = [];
    for (const f of fs.readdirSync(path.resolve(__dirname, "..", "docs"))) {
      if (!f.endsWith(".md")) continue;
      repo(`docs/${f}`)
        .split("\n")
        .forEach((line, i) => {
          if (claim.test(line)) hits.push(`docs/${f}:${i + 1}: ${line.trim()}`);
        });
    }
    console.log(`[8318-2] claims=${JSON.stringify(hits)}`);
    expect(hits).toEqual([]);
  });

  it("ROADMAP's Save queue entry describes the skip walk (lane 8360)", () => {
    const roadmap = repo("docs/ROADMAP.md");
    const entry = roadmap.slice(roadmap.indexOf("- [x] Save queue")).split("\n- ")[0];
    expect(entry).toMatch(/403/);
    expect(entry).toMatch(/skipping tracks/);
  });
});
