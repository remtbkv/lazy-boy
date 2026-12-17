// Lane 70162 (hand mutants over src/app/api/): the search payloads' ETag carries the store epoch
// ("a restored database starts its versions over", src/app/api/search/library/route.ts:15-16) and
// the UTC day ("the version cannot see an in-place re-tag of a track's name or art ... staleness is
// bounded at ~72h for a visitor who comes every UTC day, plus 24 h for each day away", :42-45);
// history's says the same (history/route.ts:10-12). A browser holding an ETag from before a
// restore, or from yesterday, must get a 200 with the current body, never a 304 onto its old copy.
// Red on mutants M70 (the epoch dropped from the library ETag) and M71 (the day dropped from the
// history ETag). The gate and the store are stubbed; the version stays the same throughout, so only
// the epoch or the day can move the tag.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const st = vi.hoisted(() => ({ epoch: "ep1" }));

vi.mock("@/lib/require-user", () => ({ requireRouteUser: async () => ({ uid: "aaaaaaaaaaaa", admin: false }) }));
vi.mock("@/lib/db", async (orig) => {
  const real = await orig<typeof import("@/lib/db")>();
  return {
    LIBRARY_INDEX_SHAPE: real.LIBRARY_INDEX_SHAPE,
    HISTORY_INDEX_SHAPE: real.HISTORY_INDEX_SHAPE,
    forUser: () => ({
      getLibraryIndexVersion: async () => 7,
      getHistoryIndexVersion: async () => 7,
      storeEpoch: async () => st.epoch,
      getLibraryIndex: async () => ({ tracks: [] }),
      getHistoryIndex: async () => ({ tracks: [], plays: [] }),
    }),
  };
});

// Lane 70468 (finding 70421-1): both routes imported once here, after the mocks, so the first
// case no longer pays the route graph's cold transform inside its 15 s.
const libraryRoute = await import("@/app/api/search/library/route");
const historyRoute = await import("@/app/api/search/history/route");
const ROUTES = {
  library: async () => libraryRoute.GET,
  history: async () => historyRoute.GET,
};
const get = async (kind: keyof typeof ROUTES, etag?: string) =>
  (await ROUTES[kind]())(new Request(`http://127.0.0.1:3000/api/search/${kind}`, { headers: etag ? { "if-none-match": etag } : {} }));

describe("search ETags move with the store epoch and the UTC day (lane 70162, M70 M71)", () => {
  beforeEach(() => {
    st.epoch = "ep1";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-12-10T12:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  for (const kind of Object.keys(ROUTES) as (keyof typeof ROUTES)[]) {
    it(`${kind}: after a restore (new epoch, same version) the old ETag gets a 200`, async () => {
      const old = (await get(kind)).headers.get("etag")!;
      expect((await get(kind, old)).status).toBe(304); // control: unchanged, revalidates
      st.epoch = "ep2";
      expect((await get(kind, old)).status).toBe(200);
    });

    it(`${kind}: the next UTC day (same version) the old ETag gets a 200`, async () => {
      const old = (await get(kind)).headers.get("etag")!;
      vi.setSystemTime(Date.parse("2026-12-11T00:30:00Z"));
      expect((await get(kind, old)).status).toBe(200);
    });
  }
});
