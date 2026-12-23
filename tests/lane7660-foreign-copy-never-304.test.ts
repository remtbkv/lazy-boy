// Lane 7660, review of lane 7659 (audit F2): a stored copy that is not this user's current-shape
// body must never be revalidated, so a 304 can never answer with it. The route side (another
// user's ETag gets a 200) is tests/isolation/search-payloads.test.ts; this is the browser side:
// such a record sends no If-None-Match, and a 304 answered anyway is no payload.
import { afterEach, describe, expect, it, vi } from "vitest";
import { libraryOk, PayloadCopy, slotFor, writeStored, type SearchKV } from "@/lib/search-cache";
import { LIBRARY_INDEX_SHAPE } from "@/lib/search-shape";

function memoryKV(): SearchKV & { map: Map<string, unknown> } {
  const map = new Map<string, unknown>();
  return {
    map,
    keys: async () => [...map.keys()],
    get: async (k) => map.get(k),
    replace: async (k, v, drop) => {
      [...map.keys()].filter(drop).forEach((x) => map.delete(x));
      map.set(k, v);
    },
    del: async (ks) => ks.forEach((k) => map.delete(k)),
    clear: async () => map.clear(),
  };
}

const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const URL_LIB = "/api/search/library";
const body = (u: string) => ({ u, v: "41", images: ["i"], albums: ["a"], playlists: ["p"], tracks: [["n", "ar", 0, 0, [0]]] });
const tag = (u: string, shape = LIBRARY_INDEX_SHAPE) => `"lib-${shape}-${u}-0-41-2026-12-01"`;

/** A fetch that records each request's If-None-Match and always answers 304 with `etag`. */
function always304(etag: string): (string | null)[] {
  const seen: (string | null)[] = [];
  vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    seen.push(new Headers(init?.headers).get("if-none-match"));
    return new Response(null, { status: 304, headers: { ETag: etag, "Cache-Control": "private, no-store" } });
  });
  return seen;
}

afterEach(() => vi.unstubAllGlobals());

describe("F2 review: only this user's current-shape copy is ever revalidated", () => {
  it("another user's record: no If-None-Match, and a 304 is no payload", async () => {
    const kv = memoryKV();
    await writeStored(kv, slotFor(B, "library"), "41", JSON.stringify(body(B)), tag(B));
    const copy = new PayloadCopy(kv, slotFor(A, "library"), libraryOk);
    const seen = always304(tag(B));
    expect(await copy.fetch(URL_LIB, A)).toBeNull();
    expect(seen).toEqual([null]);
    expect(kv.map.size).toBe(0); // the foreign record is cleared, as readStoredCopy does
  });

  it("a record under this user's key whose body names another user: no If-None-Match", async () => {
    const kv = memoryKV();
    const key = JSON.stringify([A, "0", "library", "all", "41", LIBRARY_INDEX_SHAPE]);
    kv.map.set(key, { u: A, text: JSON.stringify(body(B)), etag: tag(A) });
    const copy = new PayloadCopy(kv, slotFor(A, "library"), libraryOk);
    const seen = always304(tag(A));
    expect(await copy.fetch(URL_LIB, A)).toBeNull();
    expect(seen).toEqual([null]);
  });

  it("an older payload shape's record: no If-None-Match, and a 304 is no payload", async () => {
    const kv = memoryKV();
    const old = { ...slotFor(A, "library"), shape: "old-shape" };
    await writeStored(kv, old, "41", JSON.stringify(body(A)), tag(A, "old-shape"));
    const copy = new PayloadCopy(kv, slotFor(A, "library"), libraryOk);
    const seen = always304(tag(A, "old-shape"));
    expect(await copy.fetch(URL_LIB, A)).toBeNull();
    expect(seen).toEqual([null]);
  });
});
