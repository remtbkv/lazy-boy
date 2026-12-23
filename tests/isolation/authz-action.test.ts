// The authz map's action cells (docs/multi-user/AUTHZ.md), run through the real Auth.js.
import { beforeAll, expect, vi } from "vitest";
import { runCells } from "./authz-cells";
import { dump, spotifyCalls } from "./authz-harness";

vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));
vi.mock("next/font/google", () => ({ Figtree: () => ({ variable: "" }), Geist_Mono: () => ({ variable: "" }) }));

// 70227: load the module graph once under its own timeout, so the first case's 15 s is not spent on the cold transform.
// No cell observes an import-time effect any more, so the hook checks for one itself (70421-6).
beforeAll(async () => {
  const before = await dump();
  const calls = spotifyCalls.length;
  await import("@/app/(app)/actions");
  expect(await dump(), "the actions module wrote the store at import time").toBe(before);
  expect(spotifyCalls.slice(calls), "the actions module called Spotify at import time").toEqual([]);
}, 120_000);

runCells(["action"]);
