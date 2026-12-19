// Lane 71771, finding 71761 F1 (lane 71761's attack on fix/71730-port; its test, brought in and extended). The
// browser's copy of a user's history after their session ended.
//
// user-storage.ts: "Sign-out, and a 401 that carries the signed-out marker, clear every user's entries on this
// device". SegmentHistory.request (search-pair.ts) runs that clear when a segment answers the signed-out 401, but
// SegmentHistory.fetch stores the segments that answered 200 only after every request of the burst has landed and
// an idle callback has run, so each of those writes landed AFTER the clear and put the user's months back into
// `lb-search@<uid>`. search-cache.ts's `ended` flag stopped such a write only on the page whose own Log out form ran
// (clearStored); the signed-out 401 path never set it. den-home's library body, parsed on idle when segments are
// on, was written the same way after a clear.
//
// Scenario: A opens Home on a shared browser (first visit or after a sign-out: every month is requested at
// mount). While the burst is in flight A's session ends somewhere else (Log out in a second tab, Disconnect, an
// admin removal). The months answered before the session ended were written to IndexedDB after the tab cleared it.
// B, the next person at that browser, found A's plays in IndexedDB (`lb-search@<A's uid>`).
//
// The fix: clearThisBrowser marks this page load cleared (user-storage.ts browserCleared) and writeStored stores
// nothing once it is. Each case loads the modules fresh (vi.resetModules), because that mark lasts for the module's
// life, as it does for a page load.
//
// The KV here is a Map standing in for the IndexedDB database `lb-search@<uid>`; the indexedDB stub's
// deleteDatabase empties it when that name is deleted, which is what the real delete does to idbKV(uid)'s data.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HistoryManifest, HistorySegment } from "@/lib/history-segments";
import type { SearchKV } from "@/lib/search-cache";
import { HISTORY_SEGMENT_SHAPE } from "@/lib/search-shape";
import { SIGNED_OUT_HEADER, userStorageName } from "@/lib/user-storage";
import { f1Segment, type F1Segment } from "./fixtures/history-f1-segments";

const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const EPOCH = "e7";
const MANIFEST: HistoryManifest = { epoch: EPOCH, segments: [["2026-11", 3, 5], ["2026-10", 2, 2], ["catalog", 1, 1]] };
const versionOf = (s: string) => MANIFEST.segments.find(([k]) => k === s)![1];
const seg = (s: F1Segment, u = A) => f1Segment(s, u, `${EPOCH}.${versionOf(s)}`) as HistorySegment;
const url = (s: string) => `/api/search/h/${s}?v=${EPOCH}.${versionOf(s)}&s=${HISTORY_SEGMENT_SHAPE}`;
const LIBRARY = JSON.stringify({ u: A, v: "41", images: [], albums: [], playlists: [], tracks: [["Song L", "Artist 9", -1, -1, 1000]] });

let SegmentHistory: typeof import("@/lib/search-pair").SegmentHistory;
let cache: typeof import("@/lib/search-cache");
let storage: typeof import("@/lib/user-storage");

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

type Res = { ok: boolean; status: number; headers: { get(n: string): string | null }; text(): Promise<string> };
const ok = (body: unknown): Res => ({
  ok: true,
  status: 200,
  headers: { get: () => null },
  text: async () => JSON.stringify(body),
});
// The app's own 401 for a session that is gone (require-user.ts; user-storage.ts isSignedOutResponse).
const signedOut = (): Res => ({
  ok: false,
  status: 401,
  headers: { get: (n) => (n.toLowerCase() === SIGNED_OUT_HEADER ? "1" : null) },
  text: async () => "",
});

const flush = async () => {
  for (let k = 0; k < 20; k++) await new Promise((r) => setTimeout(r, 0));
};

function page(uid: string, answers: Record<string, Res>) {
  const kv = memoryKV();
  const deleted: string[] = [];
  // This browser's IndexedDB: one database, the page user's `lb-search@<uid>`, whose data is `kv.map`.
  vi.stubGlobal("indexedDB", {
    databases: async () => [{ name: userStorageName(uid, "lb-search") }],
    deleteDatabase: (name: string) => {
      deleted.push(name);
      if (name === userStorageName(uid, "lb-search")) kv.map.clear();
    },
  });
  const idleQ: (() => void)[] = [];
  const h = new SegmentHistory({
    uid,
    manifest: MANIFEST,
    kv,
    fetch: async (u) => answers[u] ?? signedOut(),
    idle: (cb) => void idleQ.push(cb),
  });
  const runIdle = () => {
    while (idleQ.length) idleQ.shift()!();
  };
  return { h, kv, deleted, runIdle };
}

async function settle<T>(p: Promise<T>, run: () => void): Promise<T> {
  let done = false;
  let v!: T;
  void p.then((x) => {
    done = true;
    v = x;
  });
  for (let k = 0; k < 20 && !done; k++) {
    await flush();
    run();
  }
  if (!done) throw new Error("fetch() did not settle");
  return v;
}

const ALL_OK = () => ({
  [url("2026-11")]: ok(seg("2026-11")),
  [url("2026-10")]: ok(seg("2026-10")),
  [url("catalog")]: ok(seg("catalog")),
});

beforeEach(async () => {
  // A fresh page load: the cleared mark and search-cache's `ended` start false.
  vi.resetModules();
  ({ SegmentHistory } = await import("@/lib/search-pair"));
  cache = await import("@/lib/search-cache");
  storage = await import("@/lib/user-storage");
  const empty = { length: 0, key: () => null, removeItem: () => {} };
  vi.stubGlobal("localStorage", empty);
  vi.stubGlobal("sessionStorage", empty);
});
afterEach(() => vi.unstubAllGlobals());

describe("71761 F1: a segment burst cut by the end of the session", () => {
  it("control: every segment answers the signed-out 401, the browser is cleared and nothing is stored", async () => {
    const { h, kv, deleted, runIdle } = page(A, {});
    expect(await settle(h.fetch(), runIdle)).toBeNull();
    await flush();
    expect(deleted).toContain(userStorageName(A, "lb-search"));
    expect(kv.map.size).toBe(0);
  });

  it("control: every segment answers 200, no clear: all three are stored under A and the merge is answered", async () => {
    const { h, kv, deleted, runIdle } = page(A, ALL_OK());
    const merged = await settle(h.fetch(), runIdle);
    await flush();
    expect(deleted).toEqual([]);
    expect(JSON.stringify(merged)).toContain("Song A");
    const segs = [...kv.map.keys()].map((k) => (JSON.parse(k) as string[])[3]).sort();
    expect(segs).toEqual(["2026-10", "2026-11", "catalog"]);
    expect(JSON.stringify([...kv.map.values()])).toContain("Song A");
  });

  it("two months answered before the session ended, the third answers the signed-out 401: nothing of A's stays in IndexedDB", async () => {
    const { h, kv, deleted, runIdle } = page(A, { [url("2026-11")]: ok(seg("2026-11")), [url("2026-10")]: ok(seg("2026-10")) });
    const p = h.fetch();
    await flush();
    // The 401 has landed and the clear has run: A's database was deleted, as user-storage.ts promises.
    expect(deleted).toContain(userStorageName(A, "lb-search"));
    expect(kv.map.size).toBe(0);
    // The page finishes its burst on idle. The history half is incomplete, so nothing is shown...
    expect(await settle(p, runIdle)).toBeNull();
    await flush();
    // ...and nothing of A's may be left behind for the next person at this browser.
    const left = JSON.stringify([...kv.map.entries()]);
    expect(left).not.toContain("Song A");
    expect(kv.map.size).toBe(0);
  });

  it("the whole burst answered 200, then another fetcher's signed-out 401 cleared before the idle parse: nothing stored", async () => {
    const { h, kv, deleted, runIdle } = page(A, ALL_OK());
    const p = h.fetch();
    await flush();
    // Every month has landed, unparsed (no idle callback yet). Home's library request, or the on-load sync, answers
    // the signed-out 401 now (den-home.tsx fetchPayload and sync-on-load.tsx both call clearIfSignedOut).
    storage.clearIfSignedOut(signedOut(), A);
    await flush();
    expect(deleted).toContain(userStorageName(A, "lb-search"));
    await settle(p, runIdle);
    await flush();
    expect(JSON.stringify([...kv.map.entries()])).not.toContain("Song A");
    expect(kv.map.size).toBe(0);
  });

  it("den-home's library body, parsed on idle after the signed-out 401, is not stored", async () => {
    const kv = memoryKV();
    vi.stubGlobal("indexedDB", { databases: async () => [], deleteDatabase: () => kv.map.clear() });
    storage.clearIfSignedOut(signedOut(), A);
    await flush();
    // den-home.tsx keep("library"): writeStored(idbKV(uid), slotFor(uid, "library"), v, text).
    await cache.writeStored(kv, cache.slotFor(A, "library"), "41", LIBRARY);
    expect(kv.map.size).toBe(0);
  });

  it("a 503, a plain 401 and a 401 the marker is not on clear nothing, and storing goes on", async () => {
    const kv = memoryKV();
    const deleted: string[] = [];
    vi.stubGlobal("indexedDB", { databases: async () => [], deleteDatabase: (n: string) => void deleted.push(n) });
    storage.clearIfSignedOut({ status: 503, headers: { get: (n) => (n.toLowerCase() === SIGNED_OUT_HEADER ? "1" : null) } }, A);
    storage.clearIfSignedOut({ status: 401, headers: { get: () => null } }, A);
    await flush();
    expect(deleted).toEqual([]);
    await cache.writeStored(kv, cache.slotFor(A, "library"), "41", LIBRARY);
    expect(kv.map.size).toBe(1);
  });

  it("probe (held): a body that names another user is neither merged nor stored under the page's user", async () => {
    // The browser's cookie now belongs to B (a sign-in in another tab); A's tab asks for its segments.
    const { h, kv, runIdle } = page(A, {
      [url("2026-11")]: ok(seg("2026-11", B)),
      [url("2026-10")]: ok(seg("2026-10", B)),
      [url("catalog")]: ok(seg("catalog", B)),
    });
    expect(await settle(h.fetch(), runIdle)).toBeNull();
    await flush();
    expect(kv.map.size).toBe(0);
  });

  it("probe (held): after this page's own Log out form (clearStored) a late segment is not written back", async () => {
    const { h, kv, runIdle } = page(A, ALL_OK());
    const p = h.fetch();
    await flush();
    await cache.clearStored(kv); // chrome.tsx's onSubmit: sets search-cache.ts's `ended` for this page load
    await settle(p, runIdle);
    await flush();
    expect(kv.map.size).toBe(0);
  });
});
