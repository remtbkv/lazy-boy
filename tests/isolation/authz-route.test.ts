// The authz map's route cells (docs/multi-user/AUTHZ.md), run through the real Auth.js.
import { beforeAll, expect, vi } from "vitest";
import { runCells } from "./authz-cells";
import { dump, seedRem, spotifyCalls } from "./authz-harness";
import { ENTRIES } from "./authz-registry";

vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));
vi.mock("next/font/google", () => ({ Figtree: () => ({ variable: "" }), Geist_Mono: () => ({ variable: "" }) }));

// 70475-8: the store's first open and seed, and every route module the cells invoke, load once here under this
// hook's own timeout, so no entry's first cell spends its 15 s on the cold start. Lane 70572 alone before this hook
// (load 24-145): the first cell, GET /api/build no session, 2.7-17.5 s, and with GET /api/now-playing no session
// (15.0 s) it timed out at load 145. With it (load 21-152): the hook 17.9-47.2 s, the first cell 1.3-13.4 s.
// No cell observes an import-time effect any more, so the hook checks for one itself (70421-6).
beforeAll(async () => {
  await seedRem();
  const before = await dump();
  const calls = spotifyCalls.length;
  for (const e of ENTRIES.filter((x) => x.kind === "route" && x.invoke)) {
    await import(/* @vite-ignore */ `@/${e.file.replace(/^src\//, "").replace(/\.tsx?$/, "")}`);
  }
  expect(await dump(), "a route module wrote the store at import time").toBe(before);
  expect(spotifyCalls.slice(calls), "a route module called Spotify at import time").toEqual([]);
}, 120_000);

runCells(["route"]);
