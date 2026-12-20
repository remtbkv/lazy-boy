// Lane 71793, lane 71782's C4: Home's built search set stored as one browser record (src/app/(app)/home/search-set.ts,
// search-cache.ts kind "set"). Known answers:
//  - setBody, then JSON text, then entriesFromSet gives back the same entries in the same order: nulls, an empty
//    string, duplicate playlist names, plays with and without a source, Han names with their folds kept as stored;
//  - setOk refuses a body with a slot missing, an index outside its table, an odd flat play list or a non-boolean k;
//  - the record is the user's own slot: writeStored then readStored round-trips it under the page's uid, another
//    uid's key in the store clears it (readStored's rule), and the segment read (readStoredSegments) leaves it be.
import { describe, expect, it } from "vitest";
import { entriesFromSet, setBody, setOk, type SetEntry } from "@/app/(app)/home/search-set";
import { readStoredCopy, readStoredSegments, slotFor, writeStored, type SearchKV, type Slot } from "@/lib/search-cache";

// Converge reads a slot as readStoredCopy, the body with its ETag (land 71758); the record carries no ETag.
const readStored = async <T,>(kv: SearchKV, slot: Slot, ok: (d: unknown) => boolean): Promise<T | null> =>
  (await readStoredCopy<T>(kv, slot, ok))?.body ?? null;
import { SEARCH_SET_SHAPE } from "@/lib/search-shape";

const UID = "ownerownerow";
const OTHER = "otherotherot";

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

const entry = (name: string, artist: string, o: Partial<SetEntry> = {}): SetEntry => ({
  key: `${artist.toLowerCase()}\n${name.toLowerCase()}`,
  name,
  artist,
  image: null,
  album: null,
  playlists: [],
  plays: [],
  fn: name.toLowerCase(),
  fa: artist.toLowerCase(),
  ...o,
});
const ENTRIES: SetEntry[] = [
  entry("Night Drive", "Lab Artist", {
    image: "https://i.scdn.co/image/a",
    album: "Album A",
    playlists: ["Mix", "Mix", "Road"],
    plays: [{ minute: 29_400_000, source: "Mix" }, { minute: 29_399_000, source: null }],
  }),
  entry("Never Played", "Other", { image: "", album: "Album A", playlists: ["Road"] }),
  entry("再見只是陌生人", "庄心妍", { fn: "再见只是陌生人", fa: "庄心妍", plays: [{ minute: 29_000_000, source: "Mix" }] }),
  entry("Same Name", "Lab Artist", { plays: [{ minute: 1, source: "Radio" }] }),
];

describe("lane 71793 C4: the set record", () => {
  it("round-trips the entries through JSON text, in order", () => {
    const text = JSON.stringify(setBody(UID, ENTRIES, true));
    const back = JSON.parse(text);
    expect(setOk(back)).toBe(true);
    expect(back.u).toBe(UID);
    expect(back.k).toBe(true);
    expect(entriesFromSet(back)).toEqual(ENTRIES);
  });

  it("setOk refuses a short tuple, an index outside its table, an odd play list, a missing k", () => {
    const ok = setBody(UID, ENTRIES, false);
    const bad = (f: (b: ReturnType<typeof setBody>) => void) => {
      const b = JSON.parse(JSON.stringify(ok));
      f(b);
      return setOk(b);
    };
    expect(setOk(ok)).toBe(true);
    expect(bad((b) => b.e[0].pop())).toBe(false);
    expect(bad((b) => (b.e[0][4] = b.images.length))).toBe(false);
    expect(bad((b) => (b.e[0][6] = [99]))).toBe(false);
    expect(bad((b) => b.e[0][7].push(5))).toBe(false);
    expect(bad((b) => (b.e[0][7][1] = 99))).toBe(false);
    expect(bad((b) => delete (b as { k?: boolean }).k)).toBe(false);
  });

  it("is this user's slot: stored and read back, cleared beside another user's key, untouched by the segment read", async () => {
    const kv = memoryKV();
    const slot = slotFor(UID, "set");
    expect(slot.shape).toBe(SEARCH_SET_SHAPE);
    await writeStored(kv, slot, null, JSON.stringify(setBody(UID, ENTRIES, true)));
    const segs = await readStoredSegments(kv, UID, { epoch: "e1", segments: [["2026-12", 1, 1]] });
    expect(segs).toEqual([]);
    expect(kv.map.size).toBe(1);
    const read = await readStored<ReturnType<typeof setBody>>(kv, slot, setOk);
    expect(read && entriesFromSet(read)).toEqual(ENTRIES);
    // Another user's body in this user's slot is no body.
    const kv2 = memoryKV();
    await writeStored(kv2, slot, null, JSON.stringify(setBody(OTHER, ENTRIES, true)));
    expect(await readStored(kv2, slot, setOk)).toBeNull();
    // Another user's key in the store clears it, the set record with it.
    await writeStored(kv, slotFor(OTHER, "library"), "1", JSON.stringify({ u: OTHER, tracks: [] }));
    expect(await readStored(kv, slot, setOk)).toBeNull();
    expect(kv.map.size).toBe(0);
  });
});
