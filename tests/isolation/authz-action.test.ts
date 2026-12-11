// The authz map's action cells (docs/multi-user/AUTHZ.md), run through the real Auth.js.
import { beforeAll, vi } from "vitest";
import { runCells } from "./authz-cells";

vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));
vi.mock("next/font/google", () => ({ Figtree: () => ({ variable: "" }), Geist_Mono: () => ({ variable: "" }) }));

// 70227: load the module graph once under its own timeout, so the first case's 15 s is not spent on the cold transform.
beforeAll(async () => {
  await import("@/app/(app)/actions");
}, 120_000);

runCells(["action"]);
