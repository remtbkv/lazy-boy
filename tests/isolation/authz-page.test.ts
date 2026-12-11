// The authz map's page cells (docs/multi-user/AUTHZ.md), run through the real Auth.js.
import { beforeAll, vi } from "vitest";
import { runCells } from "./authz-cells";
import { ENTRIES } from "./authz-registry";

vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));
vi.mock("next/font/google", () => ({ Figtree: () => ({ variable: "" }), Geist_Mono: () => ({ variable: "" }) }));

// The first cell of each page used to pay the cold transform of that page's module graph inside
// its 15 s testTimeout: "page /home > no session → deny" took 15008 ms on a loaded Mac (finding
// 70226-1, lane 70340). Every page and layout module the cells invoke is imported once here,
// under this hook's own timeout, so each cell's import returns the cached module.
beforeAll(async () => {
  for (const e of ENTRIES.filter((x) => (x.kind === "page" || x.kind === "layout") && x.invoke)) {
    await import(/* @vite-ignore */ `@/${e.file.replace(/^src\//, "").replace(/\.tsx?$/, "")}`);
  }
}, 120_000);

runCells(["page", "layout"]);
