// Lane 8274, finding 7895-1: clearUserDatabases (src/lib/user-storage.ts) deletes the bare
// `lb-search` database and the page user's own `lb-search@<uid>` by name, and finds other users'
// with indexedDB.databases(). It used to await databases() before deleting anything, so a
// databases() that rejected or never settled deleted nothing, not even the two names that need no
// list, and the signed-out 401 and leaveForAnotherUser left the user's search payloads in the
// browser. Lane 13 fixed the same loss for a browser with no databases() (the last case of
// tests/isolation/user-storage.test.ts); the control here is that case.
// No row awaits a databases() that never settles, so none can hang.
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearIfSignedOut, clearUserDatabases, userStorageName } from "@/lib/user-storage";

const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const signedOut = { status: 401, headers: new Headers({ "x-lb-signed-out": "1" }) };
const settle = () => new Promise((r) => setTimeout(r, 0));
const empty = () => ({ length: 0, key: () => null, removeItem: () => {} });
const rejects = () =>
  Promise.reject(new DOMException("The operation failed for reasons unrelated to the database itself", "UnknownError"));
const neverSettles = () => new Promise<{ name?: string }[]>(() => {});

function fakeIndexedDB(names: string[], databases?: () => Promise<{ name?: string }[]>) {
  const live = new Set(names);
  return {
    live,
    deleteDatabase: (n: string) => {
      live.delete(n);
      return {} as IDBOpenDBRequest;
    },
    ...(databases ? { databases } : {}),
  };
}

function stubBrowser(idb: ReturnType<typeof fakeIndexedDB>) {
  vi.stubGlobal("indexedDB", idb);
  vi.stubGlobal("localStorage", empty());
  vi.stubGlobal("sessionStorage", empty());
}

describe("7895-1: a databases() that fails still deletes the names known without a list", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("control: no databases() at all deletes the bare and the page user's copy (lane 13)", async () => {
    const idb = fakeIndexedDB(["lb-search", userStorageName(A, "lb-search"), userStorageName(B, "lb-search")]);
    stubBrowser(idb);
    clearIfSignedOut(signedOut, A);
    await settle();
    expect([...idb.live]).toEqual([userStorageName(B, "lb-search")]);
  });

  it("databases() rejects: the signed-out 401 still deletes the bare and the page user's copy", async () => {
    const idb = fakeIndexedDB(["lb-search", userStorageName(A, "lb-search"), userStorageName(B, "lb-search")], rejects);
    stubBrowser(idb);
    clearIfSignedOut(signedOut, A);
    await settle();
    expect([...idb.live]).toEqual([userStorageName(B, "lb-search")]);
  });

  it("databases() rejects: clearUserDatabases resolves with the two names it deleted", async () => {
    const idb = fakeIndexedDB(["lb-search", userStorageName(A, "lb-search")], rejects);
    await expect(clearUserDatabases(idb, A)).resolves.toEqual(["lb-search", userStorageName(A, "lb-search")]);
    expect([...idb.live]).toEqual([]);
  });

  it("databases() never settles: the signed-out 401 still deletes the bare and the page user's copy", async () => {
    const idb = fakeIndexedDB(["lb-search", userStorageName(A, "lb-search"), userStorageName(B, "lb-search")], neverSettles);
    stubBrowser(idb);
    clearIfSignedOut(signedOut, A);
    await settle();
    expect([...idb.live]).toEqual([userStorageName(B, "lb-search")]);
  });

  it("databases() never settles: the deletes do not wait on the list (direct call, not awaited)", async () => {
    const idb = fakeIndexedDB(["lb-search", userStorageName(A, "lb-search")], neverSettles);
    void clearUserDatabases(idb, A);
    await settle();
    expect([...idb.live]).toEqual([]);
  });
});
