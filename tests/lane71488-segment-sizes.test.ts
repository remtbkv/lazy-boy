// Lane 71488 (P3; lane 71479's PLAN_LANES.md "71488"): the history segments' sizes against the Data Cache's 2 MiB
// item limit, on a seeded synthetic store written through the app's own writers (scripts/fixture-history.mjs).
// The full-size measurements (the owner's Oct 14 shape and its projections) are the lane's REPORT.md; this file
// keeps the rule they rest on true at a size a test can afford:
//   - the item is measured as Next 16.2.6 measures it (the rule's source lines are checked below): userCache's
//     owner stamp, JSON-encoded twice, counted in UTF-16 units, so it is larger than the raw body;
//   - on a seeded store, every month segment's item is under 50% of the limit and the catalog's under 75%, and
//     the segments' raw bytes sum to more than the single body's (each segment interns its own strings);
//   - the manifest counts stored plays (skipped ones included), a segment serves the not-skipped ones (Codex
//     review item 16: 22,040 stored against 21,559 served in October).
// Real: db.ts against the throwaway file (tests/setup.ts). The known answers for F1's items are computed apart
// from this code (the lane's f1_item.py: 385, 358 and 257 units).
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  DATA_CACHE_ITEM_LIMIT,
  RESPONSE_CAP,
  dataCacheItemSize,
  generateHistory,
  wireSizes,
  writeHistory,
} from "../scripts/fixture-history.mjs";
import type { HistorySegment } from "@/lib/history-segments";
import { ownerStore, ownerUid } from "./owner-store";
import { rawClient, resetStore } from "./adversarial/helpers";
import { F1_SEGMENT_BODIES, type F1Segment } from "./fixtures/history-f1-segments";

const store = ownerStore();
const NEXT = path.resolve(__dirname, "../node_modules/next/dist/server");

describe("the item size rule, as Next 16.2.6 applies it", () => {
  it("Next's source still measures JSON.stringify(wrapper).length against 2 * 1024 * 1024", () => {
    const set = readFileSync(path.join(NEXT, "lib/incremental-cache/index.js"), "utf8");
    expect(set).toContain("const itemSize = JSON.stringify(data).length;");
    expect(set).toContain("itemSize > 2 * 1024 * 1024");
    const wrap = readFileSync(path.join(NEXT, "web/spec-extension/unstable-cache.js"), "utf8");
    expect(wrap).toContain("body: JSON.stringify(result),");
  });

  it("F1's bodies: the items computed apart (385, 358, 257 units) and a Han name counted in UTF-16 units", () => {
    const want: Record<F1Segment, number> = { "2026-10": 385, "2026-11": 358, catalog: 257 };
    for (const seg of Object.keys(want) as F1Segment[]) {
      const value = JSON.parse(F1_SEGMENT_BODIES[seg]);
      expect(dataCacheItemSize("ownerownerow", value), seg).toBe(want[seg]);
    }
    const han = { tracks: [["夜曲", "周", -1, -1, 0]] };
    expect(wireSizes(JSON.stringify(han)).raw).toBe(37);
    expect(dataCacheItemSize("ownerownerow", han)).toBe(157);
  });
});

// Three months (the last one half over) and a catalog, 20% Han names, seed 71488.
const SMALL = {
  months: [
    { seg: "2026-09", plays: 500, distinct: 300, fresh: 250, skipped: 20 },
    { seg: "2026-10", plays: 450, distinct: 260, fresh: 120, skipped: 15 },
    { seg: "2026-11", plays: 300, distinct: 200, fresh: 60, skipped: 10, days: 14 },
  ],
  catalog: { rows: 700, identities: 690, shared: 20 },
  contexts: 20,
  contextShare: 0.7,
  hanShare: 0.2,
};

describe("a seeded store's segments against the limit", () => {
  const segments: HistorySegment[] = [];
  let single = { raw: 0, gzip: 0 };
  let manifest: [string, number, number][] = [];

  beforeAll(async () => {
    await resetStore();
    await writeHistory(store, await rawClient(), generateHistory(SMALL, 71488));
    manifest = (await store.getHistoryManifest()).segments;
    for (const [seg] of manifest) {
      const body = await store.readHistorySegment(seg);
      if (!body) throw new Error(`no body for ${seg}`);
      segments.push(body);
    }
    const index = await store.getHistoryIndex(null);
    single = wireSizes(JSON.stringify({ v: await store.getHistoryIndexVersion(), u: ownerUid(), ...index }));
  }, 60_000);

  it("the manifest counts the stored plays, a segment serves the not-skipped ones", () => {
    expect(manifest.map(([s, , n]) => [s, n])).toEqual([
      ["2026-11", 310],
      ["2026-10", 465],
      ["2026-09", 520],
      ["catalog", 700],
    ]);
    expect(segments.map((s) => [s.seg, s.n, s.plays.length])).toEqual([
      ["2026-11", 310, 300],
      ["2026-10", 465, 450],
      ["2026-09", 520, 500],
      ["catalog", 700, 700],
    ]);
  });

  it("every month's item is under 50% of the limit, the catalog's under 75%, each above its raw body", () => {
    for (const s of segments) {
      const { raw } = wireSizes(JSON.stringify(s));
      const item = dataCacheItemSize(ownerUid(), s);
      const share = s.seg === "catalog" ? 0.75 : 0.5;
      expect(item, s.seg).toBeLessThan(share * DATA_CACHE_ITEM_LIMIT);
      expect(item, s.seg).toBeGreaterThan(raw);
      expect(raw, s.seg).toBeLessThan(RESPONSE_CAP);
    }
  });

  it("the segments' raw bytes sum to more than the single body (each interns its own strings)", () => {
    const sum = segments.reduce((a, s) => a + wireSizes(JSON.stringify(s)).raw, 0);
    expect(single.raw).toBeGreaterThan(0);
    expect(sum).toBeGreaterThan(single.raw);
  });
});
