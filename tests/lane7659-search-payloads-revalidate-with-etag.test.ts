// Lane 7659, finding F2 (lane 7613's REPORT): both search routes answer `private, no-store`, so the
// browser keeps no copy in its HTTP cache and never revalidates one, and Home fetched them with a
// plain `fetch(url)`. The routes' 304 branches never ran and every Home visit downloaded both bodies.
// The no-store rule stays (multi-user PLAN §6.2 layer 6). The browser's own copy in IndexedDB
// (search-cache.ts) is the validator instead: it keeps the ETag its body was served with, a load
// sends that as If-None-Match, a 304 answers from the copy, and a 200 replaces it.
// The cache module runs against an in-memory map standing in for IndexedDB and a scripted fetch;
// the last block puts the real routes behind that fetch, over throwaway per-user SQLite files.
import { createClient } from "@libsql/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Uid } from "@/lib/identity";

const who = vi.hoisted(() => ({ uid: null as string | null }));

vi.mock("@/lib/require-user", async () => {
  const { SIGNED_OUT_HEADER } = await import("@/lib/user-storage");
  return {
    requireRouteUser: async () =>
      who.uid
        ? { uid: who.uid, admin: false }
        : Response.json({ error: "unauthorized" }, { status: 401, headers: { [SIGNED_OUT_HEADER]: "1" } }),
  };
});
vi.mock("@/lib/db", async (orig) => {
  const real = await orig<typeof import("@/lib/db")>();
  return { ...real, forUser: (uid: Uid) => real.forUserAt(uid, `s-${uid}`) };
});

import { forUserAt } from "@/lib/db";
import { historyOk, libraryOk, PayloadCopy, slotFor, writeStored, type SearchKV } from "@/lib/search-cache";
import { A, seedUser, useUserFiles } from "./isolation/user-dbs";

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

const UID = "aaaaaaaaaaaa";
const URL_LIB = "/api/search/library";
const LIB = { u: UID, v: "41", images: ["i"], albums: ["a"], playlists: ["p"], tracks: [["n", "ar", 0, 0, [0]]] };
const LIB2 = { ...LIB, v: "42", tracks: [["n2", "ar2", 0, 0, [0]]] };
const TAG = `"lib-v1-${UID}-0-41-2026-12-01"`;
const TAG2 = `"lib-v1-${UID}-0-42-2026-12-01"`;

type Seen = { url: string; inm: string | null };
/** A scripted fetch: records each request's If-None-Match and answers from `script` in order. */
function scriptedFetch(script: (() => Response)[]): Seen[] {
  const seen: Seen[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, inm: new Headers(init?.headers).get("if-none-match") });
    const next = script.shift();
    if (!next) throw new Error(`unscripted fetch ${url}`);
    return next();
  });
  return seen;
}
const ok200 = (body: unknown, etag: string | null) =>
  () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Cache-Control": "private, no-store", ...(etag ? { ETag: etag } : {}) },
    });
const notModified = (etag: string) => () =>
  new Response(null, { status: 304, headers: { ETag: etag, "Cache-Control": "private, no-store" } });

/** The stored record's parsed body and ETag, straight from the map. */
function record(kv: ReturnType<typeof memoryKV>) {
  const [[key, rec]] = [...kv.map.entries()] as [string, { text: string; etag?: string }][];
  return { key: JSON.parse(key) as string[], body: JSON.parse(rec.text) as unknown, etag: rec.etag ?? null };
}

afterEach(() => vi.unstubAllGlobals());

describe("F2: a load revalidates against the browser's copy", () => {
  it("a load with a stored copy sends If-None-Match equal to the ETag that copy was served with", async () => {
    const kv = memoryKV();
    await writeStored(kv, slotFor(UID, "library"), "41", JSON.stringify(LIB), TAG);
    const copy = new PayloadCopy(kv, slotFor(UID, "library"), libraryOk);
    expect(await copy.read()).toEqual(LIB);
    const seen = scriptedFetch([notModified(TAG)]);
    await copy.fetch(URL_LIB, UID);
    expect(seen).toEqual([{ url: URL_LIB, inm: TAG }]);
  });

  it("a 304 yields the stored body and leaves the stored record as it was", async () => {
    const kv = memoryKV();
    await writeStored(kv, slotFor(UID, "library"), "41", JSON.stringify(LIB), TAG);
    const before = record(kv);
    const copy = new PayloadCopy(kv, slotFor(UID, "library"), libraryOk);
    await copy.read();
    scriptedFetch([notModified(TAG)]);
    expect(await copy.fetch(URL_LIB, UID)).toEqual(LIB);
    expect(record(kv)).toEqual(before);
  });

  it("a 200 replaces the stored copy, and the next load revalidates the new one", async () => {
    const kv = memoryKV();
    await writeStored(kv, slotFor(UID, "library"), "41", JSON.stringify(LIB), TAG);
    const copy = new PayloadCopy(kv, slotFor(UID, "library"), libraryOk);
    await copy.read();
    const seen = scriptedFetch([ok200(LIB2, TAG2), notModified(TAG2)]);
    expect(await copy.fetch(URL_LIB, UID)).toEqual(LIB2);
    await vi.waitFor(() => expect(record(kv).etag).toBe(TAG2));
    expect(kv.map.size).toBe(1);
    expect(record(kv).body).toEqual(LIB2);
    expect(record(kv).key[4]).toBe("42");
    // Same visit (a retry, a refetch): the validator is the body the 200 delivered, not the mount copy.
    expect(await copy.fetch(URL_LIB, UID)).toEqual(LIB2);
    expect(seen.map((s) => s.inm)).toEqual([TAG, TAG2]);
    // And a later visit starts from it.
    const next = new PayloadCopy(kv, slotFor(UID, "library"), libraryOk);
    expect(await next.read()).toEqual(LIB2);
  });

  it("the fetch waits for the mount read, so a slow IndexedDB still gets its If-None-Match", async () => {
    const kv = memoryKV();
    await writeStored(kv, slotFor(UID, "library"), "41", JSON.stringify(LIB), TAG);
    const copy = new PayloadCopy(kv, slotFor(UID, "library"), libraryOk);
    const seen = scriptedFetch([notModified(TAG)]);
    const [stored, fetched] = await Promise.all([copy.read(), copy.fetch(URL_LIB, UID)]);
    expect(stored).toEqual(LIB);
    expect(fetched).toEqual(LIB);
    expect(seen[0].inm).toBe(TAG);
  });

  it("no copy, or a copy stored before ETags were kept: no If-None-Match, and a 200 stores its ETag", async () => {
    const kv = memoryKV();
    await writeStored(kv, slotFor(UID, "library"), "41", JSON.stringify(LIB)); // the pre-fix record
    const copy = new PayloadCopy(kv, slotFor(UID, "library"), libraryOk);
    expect(await copy.read()).toEqual(LIB);
    const seen = scriptedFetch([ok200(LIB, TAG)]);
    expect(await copy.fetch(URL_LIB, UID)).toEqual(LIB);
    expect(seen[0].inm).toBeNull();
    await vi.waitFor(() => expect(record(kv).etag).toBe(TAG));

    const empty = new PayloadCopy(memoryKV(), slotFor(UID, "library"), libraryOk);
    await empty.read();
    const seen2 = scriptedFetch([notModified(TAG)]);
    expect(await empty.fetch(URL_LIB, UID)).toBeNull(); // a 304 with nothing held is no payload
    expect(seen2[0].inm).toBeNull();
  });

  it("an untagged 200 (the routes' version-unknown path) drops the validator", async () => {
    const kv = memoryKV();
    await writeStored(kv, slotFor(UID, "library"), "41", JSON.stringify(LIB), TAG);
    const copy = new PayloadCopy(kv, slotFor(UID, "library"), libraryOk);
    await copy.read();
    const body = { ...LIB, v: null };
    const seen = scriptedFetch([ok200(body, null), ok200(body, null)]);
    expect(await copy.fetch(URL_LIB, UID)).toEqual(body);
    await vi.waitFor(() => expect(record(kv).key[4]).toBe(""));
    expect(record(kv).etag).toBeNull();
    await copy.fetch(URL_LIB, UID);
    expect(seen.map((s) => s.inm)).toEqual([TAG, null]);
  });

  it("a 200 that fails the checks is no payload and does not replace the copy", async () => {
    const kv = memoryKV();
    await writeStored(kv, slotFor(UID, "library"), "41", JSON.stringify(LIB), TAG);
    const copy = new PayloadCopy(kv, slotFor(UID, "library"), libraryOk);
    await copy.read();
    scriptedFetch([ok200({ ...LIB2, u: "bbbbbbbbbbbb" }, TAG2), notModified(TAG)]);
    expect(await copy.fetch(URL_LIB, UID)).toBeNull();
    expect(await copy.fetch(URL_LIB, UID)).toEqual(LIB); // still revalidating the good copy
    expect(record(kv).etag).toBe(TAG);
  });
});

describe("F2 end to end: the real routes behind the scripted fetch", () => {
  const ROUTES = {
    library: async () => (await import("@/app/api/search/library/route")).GET,
    history: async () => (await import("@/app/api/search/history/route")).GET,
  };
  type Answer = { status: number; inm: string | null; cacheControl: string | null };

  /** global fetch → the route handler, as user A; records what each request sent and got. */
  function routedFetch(kind: keyof typeof ROUTES): Answer[] {
    const log: Answer[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      who.uid = A;
      const req = new Request(`http://127.0.0.1:3000${String(input)}`, init);
      const res = await (await ROUTES[kind]())(req);
      log.push({ status: res.status, inm: req.headers.get("if-none-match"), cacheControl: res.headers.get("cache-control") });
      return res;
    });
    return log;
  }

  // 70475-2: a per-user file provisioned and seeded, 8.6-11.6 s alone at load 122-129 (lane 70571; census 11.9 s), past the 10 s hook default.
  beforeAll(async () => {
    useUserFiles();
    await seedUser(forUserAt(A, `s-${A}`), "A");
    const c = createClient({ url: (process.env.STORE_URL_TEMPLATE as string).replaceAll("{db}", `s-${A}`) });
    await c.executeMultiple(`
      UPDATE meta SET value = '50' WHERE key = 'write_seq';
      UPDATE meta SET value = '20' WHERE key = 'library_seq';
      DELETE FROM meta WHERE key = 'slow_seq_pub';`);
    c.close();
  }, 60_000);

  for (const kind of Object.keys(ROUTES) as (keyof typeof ROUTES)[]) {
    const ok = kind === "library" ? libraryOk : historyOk;
    it(`${kind}: a matching If-None-Match gets 304 with private, no-store still set`, async () => {
      const log = routedFetch(kind);
      const first = await fetch(`/api/search/${kind}`);
      const etag = first.headers.get("etag")!;
      expect(etag).toContain(A);
      const again = await fetch(`/api/search/${kind}`, { headers: { "If-None-Match": etag } });
      expect(again.status).toBe(304);
      expect(again.headers.get("cache-control")).toBe("private, no-store");
      expect(log.map((l) => l.cacheControl)).toEqual(["private, no-store", "private, no-store"]);
    });

    it(`${kind}: a second visit revalidates with the stored copy and the route answers 304`, async () => {
      const kv = memoryKV();
      const log = routedFetch(kind);
      const visit1 = new PayloadCopy(kv, slotFor(A, kind), ok);
      expect(await visit1.read()).toBeNull();
      const body = await visit1.fetch(`/api/search/${kind}`, A);
      expect((body as { u: string }).u).toBe(A);
      await vi.waitFor(() => expect(kv.map.size).toBe(1));

      const visit2 = new PayloadCopy(kv, slotFor(A, kind), ok);
      await visit2.read();
      expect(await visit2.fetch(`/api/search/${kind}`, A)).toEqual(body);
      expect(log.map((l) => l.status)).toEqual([200, 304]);
      expect(log[0].inm).toBeNull();
      expect(log[1].inm).toContain(A);
      expect(log[1].cacheControl).toBe("private, no-store");
    });
  }
});
