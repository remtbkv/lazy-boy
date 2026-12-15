// Lane 70870 (hand mutants over /usage's budget section at main 3cf3996c). Every /usage page test
// at 3cf3996c hands the page a telemetry result with all five down flags equal, so the page could
// pass another section's flag to BudgetSection (page.tsx:281 `down={down.budget}`) and the suite
// still passed: a dead budget read would then say "Nothing recorded yet", and a dead ledger read
// would blank the budget's rows as "Unavailable". Kills mutant 16 (REPORT.md).
// The real UsagePage rendered to markup with the mocks of tests/lane70173-usage-page.test.ts: the
// telemetry loader, the tz read and the user's store are mocked, so no store, Turso or Spotify is
// reached.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { UsageTelemetry } from "@/app/(app)/usage/telemetry";

const state = vi.hoisted(() => ({ telemetry: null as unknown }));
vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
  redirect: () => {
    throw new Error("REDIRECT /login");
  },
}));
vi.mock("@/lib/require-user", () => ({ requirePageUser: async () => ({ uid: "aaaaaaaaaaaa", admin: true }) }));
vi.mock("@/lib/tz", () => ({ tzOffsetMinutes: async () => 0 }));
vi.mock("@/lib/db", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db")>();
  return { ...real, forUser: () => ({ getCaptureHealth: async () => null }) };
});
vi.mock("@/app/(app)/usage/telemetry", () => ({ loadUsageTelemetry: async () => state.telemetry }));

const UP = { ledger: false, client: false, spotifyCalls: false, quotaWindows: false, budget: false };

function telemetry(down: Partial<UsageTelemetry["down"]>): UsageTelemetry {
  return {
    ledger: [],
    budget: [],
    spotifyCalls: [],
    client: { pages: [], opens: [], errors: [] },
    quotaWindows: [],
    down: { ...UP, ...down },
  } as UsageTelemetry;
}

/** The budget section's text: from its heading to the end of its <section>. */
async function budgetSection(down: Partial<UsageTelemetry["down"]>): Promise<string> {
  state.telemetry = telemetry(down);
  const UsagePage = (await import("@/app/(app)/usage/page")).default;
  const html = renderToStaticMarkup(await UsagePage()).replace(/<!-- -->/g, "");
  const from = html.indexOf(">budget</h2>");
  expect(from).toBeGreaterThan(-1);
  const section = html.slice(from, html.indexOf("</section>", from));
  return section.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
}

describe("70870: /usage's budget section reads the budget's own down flag", () => {
  it("control: every read up and no record reads 'Nothing recorded yet'", async () => {
    const s = await budgetSection({});
    expect(s).toContain("Nothing recorded yet");
    expect(s).not.toContain("Unavailable");
  });

  it("the budget read down and the others up: the budget section says unavailable", async () => {
    const s = await budgetSection({ budget: true });
    console.log(`[70870 wire budget down] ${s.trim()}`);
    expect(s).toContain("Unavailable");
    expect(s).not.toContain("Nothing recorded yet");
  });

  it("every other read down and the budget up: the budget section says nothing recorded", async () => {
    const s = await budgetSection({ ledger: true, client: true, spotifyCalls: true, quotaWindows: true });
    console.log(`[70870 wire others down] ${s.trim()}`);
    expect(s).toContain("Nothing recorded yet");
    expect(s).not.toContain("Unavailable");
  });
});
