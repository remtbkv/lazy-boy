// Lane 71645, findings 71350-1 and 71350-2 (from lane 71350's seeded mutants 9 and 26), in the style of
// tests/lane70162-search-etag-epoch-and-day.test.ts: the gate and the store are stubbed, Date is faked.
// - 71350-1: history/route.ts:35 `if (req.headers.get("if-none-match")?.replace(/^W\//, "") === etag) {`
//   must match the tag exactly. The version is the slow marker as decimal text (db.ts
//   getHistoryIndexVersion: Promise<string | null>), so a tag at version "9" sorts after one at "10"; a
//   `>=` there answers 304 to the stale tag and Home keeps its history copy without the new plays.
// - 71350-2: :40 `return new Response(meteredBody(JSON.stringify({ v: version, u: user.uid, ...index })), {`
//   puts the version in the body as `v` (search-cache.ts "Every route body carries its version as `v`
//   (api/search/*/route.ts)"); lane70546 pins the library's, this pins history's.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const st = vi.hoisted(() => ({ version: "9" as string | null }));

vi.mock("@/lib/require-user", () => ({ requireRouteUser: async () => ({ uid: "aaaaaaaaaaaa", admin: false }) }));
vi.mock("@/lib/db", async (orig) => {
  const real = await orig<typeof import("@/lib/db")>();
  return {
    HISTORY_INDEX_SHAPE: real.HISTORY_INDEX_SHAPE,
    forUser: () => ({
      getHistoryIndexVersion: async () => st.version,
      storeEpoch: async () => "ep1",
      getHistoryIndex: async () => ({ tracks: [], plays: [] }),
    }),
  };
});

const { GET } = await import("@/app/api/search/history/route");
const get = (etag?: string) =>
  GET(new Request("http://127.0.0.1:3000/api/search/history", { headers: etag ? { "if-none-match": etag } : {} }));

describe("search history route: exact ETag match and the body's v (lane 71645)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-10T12:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("71350-1: a tag from version 9 gets a 200 once the version is 10, though it sorts after the new tag", async () => {
    st.version = "9";
    const old = (await get()).headers.get("etag")!;
    expect((await get(old)).status).toBe(304); // control: unchanged, revalidates
    st.version = "10";
    const fresh = (await get()).headers.get("etag")!;
    expect(old > fresh).toBe(true); // the case the finding names: "9" sorts after "10" as text
    const res = await get(old);
    expect(res.status).toBe(200);
    expect(res.headers.get("etag")).toBe(fresh);
  });

  it("71350-2: the 200 body carries the history version as v", async () => {
    st.version = "7";
    const res = await get();
    expect(res.status).toBe(200);
    expect((await res.json()).v).toBe("7");
  });
});
