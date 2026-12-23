// Lane 70127 (hand mutants, S16): fetchPayload calls clearIfSignedOut on every answer
// (src/lib/search-cache.ts:203), so the search payloads' signed-out 401 clears this browser's user
// data as the other fetchers' does (user-storage.ts header: "Sign-out, and a 401 that carries the
// signed-out marker, clear every user's entries on this device"). No test held that call: dropping it
// passed every test that imports the file and the full suite. This one drives the real fetchPayload
// and PayloadCopy against a scripted fetch, fake Web Storage and a fake IndexedDB factory.
import { afterEach, describe, expect, it, vi } from "vitest";
import { historyOk, libraryOk, PayloadCopy, fetchPayload, slotFor, type SearchKV } from "@/lib/search-cache";
import { SIGNED_OUT_HEADER, userStorageName } from "@/lib/user-storage";

const UID = "aaaaaaaaaaaa";
const OTHER = "bbbbbbbbbbbb";

function fakeStorage(init: Record<string, string>) {
  const m = new Map(Object.entries(init));
  return {
    get length() {
      return m.size;
    },
    key: (i: number) => [...m.keys()][i] ?? null,
    removeItem: (k: string) => void m.delete(k),
    keys: () => [...m.keys()].sort(),
  };
}

function fakeIndexedDB(names: string[]) {
  const live = new Set(names);
  return {
    live,
    deleteDatabase: (n: string) => {
      live.delete(n);
      return {} as IDBOpenDBRequest;
    },
    databases: async () => [...live].map((name) => ({ name, version: 1 })),
  };
}

function memoryKV(): SearchKV {
  const map = new Map<string, unknown>();
  return {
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

const settle = () => new Promise((r) => setTimeout(r, 0));

function browserWithUserData() {
  const local = fakeStorage({ [userStorageName(UID, "lb-nowplaying")]: "A's player", "lb-perf": "1" });
  const session = fakeStorage({ [userStorageName(UID, "lb-days")]: "A's days" });
  const idb = fakeIndexedDB([userStorageName(UID, "lb-search"), userStorageName(OTHER, "lb-search"), "unrelated"]);
  vi.stubGlobal("localStorage", local);
  vi.stubGlobal("sessionStorage", session);
  vi.stubGlobal("indexedDB", idb);
  return { local, session, idb };
}

function answer(status: number, headers: Record<string, string>, body: unknown) {
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify(body), { status, headers }));
}

afterEach(() => vi.unstubAllGlobals());

describe("S16: the search payloads' signed-out 401 clears this browser's user data", () => {
  it("control: a 503 from the gate clears nothing and is no payload", async () => {
    const { local, session, idb } = browserWithUserData();
    answer(503, { "retry-after": "5" }, { error: "unavailable", retry: true });
    expect(await fetchPayload("/api/search/history", UID, historyOk, null, () => {})).toBeNull();
    await settle();
    expect(local.keys()).toEqual(["lb-perf", userStorageName(UID, "lb-nowplaying")].sort());
    expect(session.keys()).toEqual([userStorageName(UID, "lb-days")]);
    expect(idb.live.size).toBe(3);
  });

  it("control: a plain 401 (no signed-out marker) clears nothing", async () => {
    const { local, idb } = browserWithUserData();
    answer(401, {}, { ok: false, error: "unauthorized" });
    expect(await fetchPayload("/api/search/library", UID, libraryOk, null, () => {})).toBeNull();
    await settle();
    expect(local.keys()).toContain(userStorageName(UID, "lb-nowplaying"));
    expect(idb.live.size).toBe(3);
  });

  it("fetchPayload: the signed-out 401 is no payload and clears every user's storage and databases", async () => {
    const { local, session, idb } = browserWithUserData();
    answer(401, { [SIGNED_OUT_HEADER]: "1" }, { error: "unauthorized" });
    expect(await fetchPayload("/api/search/history", UID, historyOk, null, () => {})).toBeNull();
    await settle();
    expect(local.keys()).toEqual(["lb-perf"]);
    expect(session.keys()).toEqual([]);
    expect([...idb.live]).toEqual(["unrelated"]);
  });

  it("PayloadCopy.fetch (Home's path): the same 401 clears too", async () => {
    const { local, idb } = browserWithUserData();
    answer(401, { [SIGNED_OUT_HEADER]: "1" }, { error: "unauthorized" });
    const copy = new PayloadCopy(memoryKV(), slotFor(UID, "library"), libraryOk);
    expect(await copy.fetch("/api/search/library", UID)).toBeNull();
    await settle();
    expect(local.keys()).toEqual(["lb-perf"]);
    expect([...idb.live]).toEqual(["unrelated"]);
  });
});
