// Lane 70127 (hand mutants, S22): PayloadCopy reads storage once per page load
// (src/lib/search-cache.ts:230 `this.held ??= readStoredCopy(...)`; :233 "Reads storage once; a later
// call answers from that read"; :217-219 "a retry or a refetch later in the visit sends the ETag of the
// body it last got"). With `??=` turned into `=`, every read() and fetch() re-read IndexedDB, and every
// test that imports the file and the full suite still passed: lane 7659's refetch row waits for the
// stored record to catch up before it refetches, so the re-read finds the new copy anyway. These rows
// count the storage reads and make the store's writes fail (quota), where the re-read finds the OLD
// copy and the refetch revalidates against a body the page no longer holds.
import { afterEach, describe, expect, it, vi } from "vitest";
import { libraryOk, PayloadCopy, slotFor, writeStored, type SearchKV } from "@/lib/search-cache";

const UID = "aaaaaaaaaaaa";
const URL_LIB = "/api/search/library";
const LIB = { u: UID, v: "41", images: ["i"], albums: ["a"], playlists: ["p"], tracks: [["n", "ar", 0, 0, [0]]] };
const LIB2 = { ...LIB, v: "42", tracks: [["n2", "ar2", 0, 0, [0]]] };
const TAG = `"lib-v1-${UID}-0-41-2026-12-01"`;
const TAG2 = `"lib-v1-${UID}-0-42-2026-12-01"`;

/** An in-memory store that counts keys() calls (each readStoredCopy starts with one) and can refuse writes. */
function countingKV() {
  const map = new Map<string, unknown>();
  const kv = {
    map,
    reads: 0,
    full: false,
    keys: async () => {
      kv.reads++;
      return [...map.keys()];
    },
    get: async (k: string) => map.get(k),
    replace: async (k: string, v: unknown, drop: (k: string) => boolean) => {
      if (kv.full) throw new Error("QuotaExceededError");
      [...map.keys()].filter(drop).forEach((x) => map.delete(x));
      map.set(k, v);
    },
    del: async (ks: string[]) => ks.forEach((k) => map.delete(k)),
    clear: async () => map.clear(),
  };
  return kv satisfies SearchKV & Record<string, unknown>;
}

function scriptedFetch(script: (() => Response)[]): (string | null)[] {
  const inm: (string | null)[] = [];
  vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    inm.push(new Headers(init?.headers).get("if-none-match"));
    const next = script.shift();
    if (!next) throw new Error("unscripted fetch");
    return next();
  });
  return inm;
}
const ok200 = (body: unknown, etag: string) => () =>
  new Response(JSON.stringify(body), { status: 200, headers: { ETag: etag, "Cache-Control": "private, no-store" } });
const notModified = (etag: string) => () => new Response(null, { status: 304, headers: { ETag: etag } });
const settle = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => vi.unstubAllGlobals());

describe("S22: PayloadCopy reads the stored copy once per page load", () => {
  it("read() twice and two fetches: storage is read once", async () => {
    const kv = countingKV();
    await writeStored(kv, slotFor(UID, "library"), "41", JSON.stringify(LIB), TAG);
    kv.reads = 0;
    const copy = new PayloadCopy(kv, slotFor(UID, "library"), libraryOk);
    expect(await copy.read()).toEqual(LIB);
    expect(await copy.read()).toEqual(LIB);
    scriptedFetch([notModified(TAG), notModified(TAG)]);
    expect(await copy.fetch(URL_LIB, UID)).toEqual(LIB);
    expect(await copy.fetch(URL_LIB, UID)).toEqual(LIB);
    expect(kv.reads).toBe(1);
  });

  it("control: storage that takes the write — the refetch revalidates the 200's body", async () => {
    const kv = countingKV();
    await writeStored(kv, slotFor(UID, "library"), "41", JSON.stringify(LIB), TAG);
    const copy = new PayloadCopy(kv, slotFor(UID, "library"), libraryOk);
    await copy.read();
    const inm = scriptedFetch([ok200(LIB2, TAG2), notModified(TAG2)]);
    expect(await copy.fetch(URL_LIB, UID)).toEqual(LIB2);
    await settle();
    expect(await copy.fetch(URL_LIB, UID)).toEqual(LIB2);
    expect(inm).toEqual([TAG, TAG2]);
  });

  it("storage that refuses the write (quota): the refetch still sends the 200's ETag and a 304 answers its body", async () => {
    const kv = countingKV();
    await writeStored(kv, slotFor(UID, "library"), "41", JSON.stringify(LIB), TAG);
    const copy = new PayloadCopy(kv, slotFor(UID, "library"), libraryOk);
    await copy.read();
    kv.full = true;
    const inm = scriptedFetch([ok200(LIB2, TAG2), notModified(TAG2)]);
    expect(await copy.fetch(URL_LIB, UID)).toEqual(LIB2);
    await settle();
    expect(await copy.fetch(URL_LIB, UID)).toEqual(LIB2);
    expect(inm).toEqual([TAG, TAG2]);
  });
});
