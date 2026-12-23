// Lane 70631 (hand mutants over the request routes), finding 70631-10: the search payloads'
// "version unknown" branch. src/app/api/search/library/route.ts:30-31 "Version unknown (store hiccup): serve a
// fresh, untagged body. Tagging it with a guessed version would let a browser 304 against a body
// nothing can vouch for"; history/route.ts:21 "same contract as the library route". CLAUDE.md:
// both are "private, no-store" with "the uid ... as `u` in the body"; the browser drops a body whose
// `u` is not the page's user (src/lib/user-storage.ts bodyIsFor, search-cache.ts:208), so a body
// without `u` fails Home's search load. Every other test stubs a known version, so the branch was
// unread. Red on mutants SL1/SH2 (`version === null` as `=== undefined`: the body gets an ETag and
// a 304 answers it), SL2 (the branch's Cache-Control dropped) and SL3/SH3 (`u` dropped from its body).
// The gate and the store are stubbed as in tests/lane70162-search-etag-epoch-and-day.test.ts.
import { beforeEach, describe, expect, it, vi } from "vitest";

const st = vi.hoisted(() => ({ indexArgs: [] as unknown[] }));

vi.mock("@/lib/require-user", () => ({ requireRouteUser: async () => ({ uid: "aaaaaaaaaaaa", admin: false }) }));
vi.mock("@/lib/db", async (orig) => {
  const real = await orig<typeof import("@/lib/db")>();
  return {
    LIBRARY_INDEX_SHAPE: real.LIBRARY_INDEX_SHAPE,
    HISTORY_INDEX_SHAPE: real.HISTORY_INDEX_SHAPE,
    forUser: () => ({
      getLibraryIndexVersion: async () => null,
      getHistoryIndexVersion: async () => null,
      storeEpoch: async () => "ep1",
      getLibraryIndex: async (v: unknown) => {
        st.indexArgs.push(v);
        return { tracks: [] };
      },
      getHistoryIndex: async (v: unknown) => {
        st.indexArgs.push(v);
        return { tracks: [], plays: [] };
      },
    }),
  };
});

const libraryRoute = await import("@/app/api/search/library/route");
const historyRoute = await import("@/app/api/search/history/route");
const ROUTES = { library: libraryRoute.GET, history: historyRoute.GET };
const get = (kind: keyof typeof ROUTES, etag?: string) =>
  ROUTES[kind](new Request(`http://127.0.0.1:3000/api/search/${kind}`, { headers: etag ? { "if-none-match": etag } : {} }));

describe("search payloads when the version is unknown (lane 70631)", () => {
  beforeEach(() => {
    st.indexArgs = [];
  });

  for (const kind of Object.keys(ROUTES) as (keyof typeof ROUTES)[]) {
    it(`${kind}: a fresh, untagged, private no-store body that names its user, read uncached`, async () => {
      const res = await get(kind);
      expect({
        status: res.status,
        etag: res.headers.get("etag"),
        cacheControl: res.headers.get("cache-control"),
      }).toEqual({ status: 200, etag: null, cacheControl: "private, no-store" });
      const body = (await res.json()) as { v: unknown; u: unknown };
      expect({ v: body.v, u: body.u }).toEqual({ v: null, u: "aaaaaaaaaaaa" });
      expect(st.indexArgs).toEqual([null]);
    });

    it(`${kind}: no If-None-Match gets a 304 while the version is unknown`, async () => {
      // A tag a guessed version would produce, built from the route's own format.
      const day = new Date().toISOString().slice(0, 10);
      const shape = kind === "library" ? "lib" : "hist";
      const { LIBRARY_INDEX_SHAPE, HISTORY_INDEX_SHAPE } = await import("@/lib/db");
      const token = kind === "library" ? LIBRARY_INDEX_SHAPE : HISTORY_INDEX_SHAPE;
      for (const etag of [`"${shape}-${token}-aaaaaaaaaaaa-ep1-null-${day}"`, `"${shape}-${token}-aaaaaaaaaaaa-ep1-undefined-${day}"`]) {
        expect((await get(kind, etag)).status).toBe(200);
      }
    });
  }
});
