// Lane 71538 (finding 70178-4, decided by lane 71590 as option (b)): /friends is exempt from the
// gate census (entry-points.test.ts: "prerendered placeholder with no user data") on two grounds
// its header comment states: the page is NOT force-dynamic, so it is prerendered, and "the route
// is still gated — the (app) layout does the auth". No test held either: an added
// `export const dynamic = "force-dynamic"` passed every test that reaches the page. This pins
// both and nothing else. It never reads what the page says (the decision rules out a
// word-for-word copy pin, so a copy edit stays free).
import { describe, expect, it, vi } from "vitest";
import { become, run, seedRem, type Principal } from "./authz-harness";

vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));

const page = (await import("@/app/(app)/friends/page")) as Record<string, unknown>;
const { default: AppLayout } = await import("@/app/(app)/layout");

describe("71538: /friends stays prerendered behind the (app) layout's gate", () => {
  // Kept from lane 70178's fixed-seed test (its "opts into no dynamic rendering" case).
  it("the page opts into no dynamic rendering (it stays prerendered, which is why it is exempt from the gate)", () => {
    expect(page.dynamic).toBeUndefined();
    expect(page.revalidate).toBeUndefined();
  });

  const REFUSED: Principal[] = ["anon", "forged", "staleSecret"];
  for (const p of REFUSED) {
    it(`the (app) layout around it sends ${p} to /login`, async () => {
      await seedRem();
      await become(p);
      expect(await run(async () => AppLayout({ children: null }))).toEqual({ kind: "redirect", to: "/login" });
    });
  }

  it("control: the (app) layout renders for Rem's session", async () => {
    await seedRem();
    await become("rem");
    expect((await run(async () => AppLayout({ children: null }))).kind).toBe("value");
  });
});
