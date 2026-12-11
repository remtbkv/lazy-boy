// The authz map's page cells (docs/multi-user/AUTHZ.md), run through the real Auth.js.
import { beforeAll, expect, vi } from "vitest";
import { runCells } from "./authz-cells";
import { dump, spotifyCalls } from "./authz-harness";
import { ENTRIES } from "./authz-registry";

vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));
vi.mock("next/font/google", () => ({ Figtree: () => ({ variable: "" }), Geist_Mono: () => ({ variable: "" }) }));

// The first cell of each page used to pay the cold transform of that page's module graph inside
// its 15 s testTimeout: "page /home > no session → deny" took 15008 ms on a loaded Mac (finding
// 70226-1, lane 70340). Every page and layout module the cells invoke is imported once here,
// under this hook's own timeout, so each cell's import returns the cached module.
// No cell observes an import-time effect any more, so the hook checks for one itself: the store
// is the same before and after the imports and no Spotify call was logged (finding 70421-6).
beforeAll(async () => {
  const before = await dump();
  const calls = spotifyCalls.length;
  for (const e of ENTRIES.filter((x) => (x.kind === "page" || x.kind === "layout") && x.invoke)) {
    await import(/* @vite-ignore */ `@/${e.file.replace(/^src\//, "").replace(/\.tsx?$/, "")}`);
  }
  expect(await dump(), "a page or layout module wrote the store at import time").toBe(before);
  expect(spotifyCalls.slice(calls), "a page or layout module called Spotify at import time").toEqual([]);
}, 120_000);

runCells(["page", "layout"]);
