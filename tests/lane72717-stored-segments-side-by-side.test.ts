// Lane 72717: readStoredSegments reads the browser's segment records side by side (each read is its own open of
// IndexedDB in idbKV), where it read them one after another. The risks held here: a record read before the one
// before it answered changing what comes back, a bad record (another user's, or one with no text or count) kept
// or left in the store, and a read that fails returning half a list.
import { describe, expect, it } from "vitest";
import { readStoredSegments, slotFor, writeStored, type SearchKV } from "@/lib/search-cache";

const UID = "aaaaaaaaaaaa";
const OTHER = "bbbbbbbbbbbb";
const EPOCH = "e72717";
const MONTHS = ["2026-05", "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12"];
const manifest = { epoch: EPOCH, segments: [...MONTHS.map((m, i) => [m, i + 1, 10 + i] as [string, number, number]), ["catalog", 9, 99] as [string, number, number]] };

/** A store whose gets answer only when `release()` runs, so a test sees how many were asked for at once. */
function gatedKV() {
  const map = new Map<string, unknown>();
  let open = 0;
  let maxOpen = 0;
  const waiting: (() => void)[] = [];
  const kv: SearchKV = {
    keys: async () => [...map.keys()],
    get: (k) =>
      new Promise((done) => {
        open++;
        maxOpen = Math.max(maxOpen, open);
        waiting.push(() => {
          open--;
          done(map.get(k));
        });
      }),
    replace: async (k, v, drop) => {
      [...map.keys()].filter(drop).forEach((x) => map.delete(x));
      map.set(k, v);
    },
    del: async (ks) => ks.forEach((k) => map.delete(k)),
    clear: async () => map.clear(),
  };
  const release = async () => {
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 0));
      while (waiting.length) waiting.shift()!();
    }
  };
  return { kv, map, maxOpen: () => maxOpen, release };
}

async function seed(kv: SearchKV) {
  for (const [seg, v, n] of manifest.segments) {
    await writeStored(kv, slotFor(UID, "history", seg, EPOCH), String(v), JSON.stringify({ u: UID, seg, v }), null, n);
  }
}

describe("readStoredSegments reads the records side by side", () => {
  it("asks for every kept record before the first answers, and returns them all with their versions and counts", async () => {
    const s = gatedKV();
    await seed(s.kv);
    const read = readStoredSegments(s.kv, UID, manifest);
    await s.release();
    const out = await read;
    expect(s.maxOpen()).toBe(manifest.segments.length);
    expect(out.map((r) => [r.seg, r.v, r.n])).toEqual(manifest.segments.map(([seg, v, n]) => [seg, String(v), n]));
    for (const r of out) expect(JSON.parse(r.text)).toMatchObject({ u: UID, seg: r.seg });
  });

  it("drops a record that is not this user's or has no text or count, and keeps the rest", async () => {
    const s = gatedKV();
    await seed(s.kv);
    const keyOf = (seg: string) => [...s.map.keys()].find((k) => k.includes(seg))!;
    const k7 = keyOf("2026-07");
    const k9 = keyOf("2026-09");
    const k11 = keyOf("2026-11");
    s.map.set(k7, { ...(s.map.get(k7) as object), u: OTHER });
    s.map.set(k9, { ...(s.map.get(k9) as object), text: undefined });
    s.map.set(k11, { ...(s.map.get(k11) as object), n: undefined });
    const read = readStoredSegments(s.kv, UID, manifest);
    await s.release();
    const out = await read;
    expect(out.map((r) => r.seg)).toEqual(manifest.segments.map(([seg]) => seg).filter((m) => !["2026-07", "2026-09", "2026-11"].includes(m)));
    expect(s.map.has(k7)).toBe(false);
    expect(s.map.has(k9)).toBe(false);
    expect(s.map.has(k11)).toBe(false);
    expect(s.map.size).toBe(manifest.segments.length - 3);
  });

  it("a read that fails answers no records, not part of them", async () => {
    const s = gatedKV();
    await seed(s.kv);
    let n = 0;
    const get = s.kv.get;
    s.kv.get = (k) => (++n === 4 ? Promise.reject(new Error("blocked")) : get(k));
    const read = readStoredSegments(s.kv, UID, manifest);
    await s.release();
    expect(await read).toEqual([]);
  });
});
