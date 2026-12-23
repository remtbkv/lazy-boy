// Lane 71538 (finding 70178-4) pinned /friends as a prerendered placeholder behind the (app)
// layout's gate. Since feat/friends (docs/FRIENDS.md) the page reads the signed-in person's own
// friend rows, so it is dynamic and gates for itself before that read (a layout is not a gate:
// docs/SECURITY.md); entry-points.test.ts lists it as gated and the authz registry runs its cells.
// This keeps lane 71538's two checks, turned around: the page is dynamic, and its own render sends
// a refused principal to /login.
import { describe, expect, it, vi } from "vitest";
import { become, run, seedRem, type Principal } from "./authz-harness";

vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));

const page = (await import("@/app/(app)/friends/page")) as Record<string, unknown> & { default: () => Promise<unknown> };

describe("/friends gates for itself", () => {
  it("the page is force-dynamic (it reads per-user rows)", () => {
    expect(page.dynamic).toBe("force-dynamic");
  });

  const REFUSED: Principal[] = ["anon", "forged", "staleSecret"];
  for (const p of REFUSED) {
    it(`the page itself sends ${p} to /login`, async () => {
      await seedRem();
      await become(p);
      expect(await run(async () => page.default())).toEqual({ kind: "redirect", to: "/login" });
    });
  }

  it("control: the page renders for Rem's session", async () => {
    await seedRem();
    await become("rem");
    expect((await run(async () => page.default())).kind).toBe("value");
  });
});
