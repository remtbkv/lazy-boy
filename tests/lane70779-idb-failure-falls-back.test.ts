// Lane 70779 (hand mutants of src/lib/search-cache.ts): "Every storage failure (private mode, quota,
// no IndexedDB) reads as a miss and is otherwise silent: the page then behaves exactly as it did
// before this existed" (search-cache.ts:34-35). PayloadCopy.fetch waits for the stored read before it
// fetches (:241), so an IndexedDB failure that never settles openDb or run would hold Home's search
// payload forever. No test held the two handlers that settle them on failure: dropping
// `req.onerror = () => reject(req.error);` (:263) or narrowing `tx.onerror = tx.onabort` to
// `tx.onerror` (:281) passed every test that reaches the file and the full suite. These rows drive the
// real idbKV and PayloadCopy against a fake IndexedDB factory and a scripted fetch.
import { afterEach, describe, expect, it, vi } from "vitest";
import { idbKV, libraryOk, PayloadCopy, slotFor } from "@/lib/search-cache";

const UID = "aaaaaaaaaaaa";
const BODY = { v: "41", u: UID, tracks: [["t1", "Song", "Artist", "Album", 200000]] };

type Fake = Record<string, unknown>;

// open() answers per `openMode`; a transaction runs its requests a task later and then ends per `txMode`.
function fakeIDB(openMode: "error" | "ok", txMode: "complete" | "abort-only") {
  const tx = () => {
    const t: Fake = {};
    const reqs: Fake[] = [];
    t.objectStore = () => {
      const r = (result: unknown) => {
        const req: Fake = {};
        reqs.push(req);
        (req as { result: unknown }).result = result;
        return req;
      };
      return { getAllKeys: () => r([]), get: () => r(undefined), put: () => r(undefined), delete: () => r(undefined), clear: () => r(undefined) };
    };
    setTimeout(() => {
      for (const req of reqs) (req.onsuccess as (() => void) | undefined)?.();
      if (txMode === "complete") (t.oncomplete as () => void)();
      else {
        // An abort with no request error before it (a commit that fails): only `abort` fires.
        t.error = new Error("AbortError");
        (t.onabort as (() => void) | undefined)?.();
      }
    }, 0);
    return t;
  };
  return {
    open: () => {
      const req: Fake = {};
      setTimeout(() => {
        if (openMode === "error") {
          // Firefox's private mode before 115, a VersionError: the open request fires `error`.
          req.error = new Error("InvalidStateError");
          (req.onerror as (() => void) | undefined)?.();
        } else {
          req.result = { transaction: tx, close: () => {}, createObjectStore: () => {} };
          (req.onsuccess as () => void)();
        }
      }, 0);
      return req;
    },
  };
}

// The answer, or "hung" when nothing settles within a second.
const within = <T,>(p: Promise<T>) =>
  Promise.race([p, new Promise<"hung">((r) => setTimeout(() => r("hung"), 1000))]);

afterEach(() => vi.unstubAllGlobals());

describe("70779: an IndexedDB failure reads as a miss and Home still gets the network payload", () => {
  it("control: a working IndexedDB, empty: the read is a miss and the fetch answers the 200", async () => {
    vi.stubGlobal("indexedDB", fakeIDB("ok", "complete"));
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(BODY), { status: 200, headers: { etag: '"e1"' } }));
    const copy = new PayloadCopy(idbKV(UID), slotFor(UID, "library"), libraryOk);
    expect(await within(copy.read())).toBeNull();
    expect(await within(copy.fetch("/api/search/library", UID))).toEqual(BODY);
  });

  it("an open that fails (onerror) is a miss, and the fetch still answers (search-cache.ts:263)", async () => {
    vi.stubGlobal("indexedDB", fakeIDB("error", "complete"));
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(BODY), { status: 200 }));
    const copy = new PayloadCopy(idbKV(UID), slotFor(UID, "library"), libraryOk);
    expect(await within(copy.read())).toBeNull();
    expect(await within(copy.fetch("/api/search/library", UID))).toEqual(BODY);
  });

  it("a transaction that aborts with no error event is a miss, and the fetch still answers (search-cache.ts:281)", async () => {
    vi.stubGlobal("indexedDB", fakeIDB("ok", "abort-only"));
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(BODY), { status: 200 }));
    const copy = new PayloadCopy(idbKV(UID), slotFor(UID, "library"), libraryOk);
    expect(await within(copy.read())).toBeNull();
    expect(await within(copy.fetch("/api/search/library", UID))).toEqual(BODY);
  });
});
