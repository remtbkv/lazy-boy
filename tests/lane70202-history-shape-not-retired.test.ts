// Lane 70202, finding 70202-8 (test written by lane 70976): HISTORY_INDEX_SHAPE keys the browser's
// IndexedDB copy of the history payload (search-cache.ts, the key's `shape` part). v2 bodies have
// no catalog slot on a play (search-shape.ts), and historyOk checks only the five track slots, so
// the shape token is the one thing that keeps an older build's copy from being read: rolled back
// to "v2", a stored v2 copy reads as current and the day lists show backfill plays. No test held
// the token, so the rollback passed the suite.
import { describe, expect, it } from "vitest";
import { historyOk, readStoredCopy, slotFor, type SearchKV, type Slot } from "@/lib/search-cache";
import { HISTORY_INDEX_SHAPE } from "@/lib/search-shape";

const RETIRED = ["v1", "v2"];
const UID = "aaaaaaaaaaaa";
// readStoredCopy's body, or null (the copy's ETag is not what these cases check).
const readBody = async <T>(kv: SearchKV, slot: Slot, ok: (d: unknown) => boolean): Promise<T | null> =>
  (await readStoredCopy<T>(kv, slot, ok))?.body ?? null;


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

// A body an older build stored: five track slots (historyOk passes it), plays without the
// fourth (catalog) slot.
const V2_BODY = {
  u: UID,
  v: "907",
  images: [],
  albums: [],
  sources: ["s"],
  tracks: [["n", "ar", -1, -1, 200000]],
  plays: [[0, 29_000_000, 0]],
};

describe("the history payload's shape token", () => {
  it("is not a retired token", () => {
    expect(RETIRED).not.toContain(HISTORY_INDEX_SHAPE);
  });

  it("a copy stored under v2 reads as stale and is deleted", async () => {
    const kv = memoryKV();
    const key = JSON.stringify([UID, "0", "history", "all", "907", "v2"]);
    kv.map.set(key, { u: UID, text: JSON.stringify(V2_BODY) });
    expect(historyOk(V2_BODY)).toBe(true);
    expect(await readBody(kv, slotFor(UID, "history"), historyOk)).toBeNull();
    expect(kv.map.has(key)).toBe(false);
  });
});
