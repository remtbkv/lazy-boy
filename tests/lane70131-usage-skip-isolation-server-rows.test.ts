// Lane 70131 (finding 70118-1, test ported from lane 70118's audit). getClientLoadSpeed skipped
// only `server-error` rows before the per-page table, so the other server-only event, isolation.ts's
// `{ page: "server", event: "isolation" }` row, minted a blank `server` page on /usage for 7 days.
// It now skips every SERVER_ONLY_EVENTS name there.
// The real reportIsolation, recordClientMetrics and getClientLoadSpeed against the throwaway local
// file tests/setup.ts points the store at. No fetch, no Spotify, no network.
import { beforeEach, describe, expect, it } from "vitest";
import { getClientLoadSpeed, recordClientMetrics } from "@/lib/db";
import { reportIsolation } from "@/lib/isolation";
import { resetStore } from "./adversarial/helpers";

beforeEach(async () => {
  await resetStore();
});

describe("70118-1: server-only rows stay out of /usage's per-page table", () => {
  it("an isolation event adds no 'server' page and no error", async () => {
    await reportIsolation("owner-mismatch", "ownerownerow");
    const { pages, errors } = await getClientLoadSpeed("aaaaaaaaaaaa");
    console.log(`70131 pages=${JSON.stringify(pages)}`);
    expect(pages).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("control: a server-error row adds no page and still lists as a server error", async () => {
    await recordClientMetrics([{ session: "server", page: "/api/x", event: "server-error", meta: "d1 boom" }]);
    const { pages, errors } = await getClientLoadSpeed("aaaaaaaaaaaa");
    expect(pages).toEqual([]);
    expect(errors.map((e) => [e.page, e.kind])).toEqual([["/api/x", "server"]]);
  });

  it("control: a browser's page beside an isolation event still counts", async () => {
    await reportIsolation("owner-mismatch", "ownerownerow");
    await recordClientMetrics([
      { session: "tab", page: "/home", event: "pageview", meta: "pv:a" },
      { session: "tab", page: "/home", event: "lcp", value: 900, meta: "pv:a" },
    ]);
    const { pages } = await getClientLoadSpeed("aaaaaaaaaaaa");
    const home = pages.find((p) => p.page === "/home");
    expect([home?.views, home?.stats.lcp?.n]).toEqual([1, 1]);
  });
});
