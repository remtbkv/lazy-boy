// Lane 71545, finding 8349-2 (lane 8349's review of 3ce6e8c): the signed-out 401 path (clearIfSignedOut) and
// leaveForAnotherUser call clearThisBrowser, which set user-storage's `cleared` but never search-cache's `ended`,
// which only the sign-out form's clearStored set. So a payload 200 landing after a signed-out 401 in the same page
// load wrote the signed-out user's body back into `lb-search@<uid>`, and a read or write opened the database
// again after clearThisBrowser's delete. Decided by lane 71590 (DECIDED.md Q8): set search-cache's `ended` from
// clearThisBrowser. `ended` and `cleared` are module state, so every row imports the modules fresh.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const A = "aaaaaaaaaaaa";
const own = `lb-search@${A}`;
const tick = () => new Promise((r) => setTimeout(r, 0));
const drain = async () => {
  for (let i = 0; i < 20; i++) await tick();
};
const empty = () => ({ length: 0, key: () => null, removeItem: () => {} });

async function libs() {
  vi.resetModules();
  const us = await import("@/lib/user-storage");
  const sc = await import("@/lib/search-cache");
  return { ...us, ...sc };
}

// A Map standing in for one user's database, with SearchKV's contract.
function mapKV() {
  const m = new Map<string, unknown>();
  return {
    m,
    kv: {
      keys: async () => [...m.keys()],
      get: async (k: string) => m.get(k),
      replace: async (key: string, value: unknown, drop: (k: string) => boolean) => {
        for (const k of [...m.keys()]) if (drop(k)) m.delete(k);
        m.set(key, value);
      },
      del: async (keys: string[]) => keys.forEach((k) => m.delete(k)),
      clear: async () => m.clear(),
    },
  };
}

// An IndexedDB that records opens and deletes; an open never answers, so only the log is read.
function recordingIDB() {
  const log: [op: "open" | "delete", name: string][] = [];
  return {
    log,
    open: (name: string) => (log.push(["open", name]), {}),
    deleteDatabase: (name: string) => (log.push(["delete", name]), {}),
    databases: () => Promise.resolve([]),
  };
}

const library = JSON.stringify({ u: A, v: "v1", tracks: [] });
const res = (status: number, text: string, headers: Record<string, string> = {}) =>
  new Response(status === 204 || status === 304 ? null : text, { status, headers });

// The two halves as Home fetches them: history first, then the library 200 landing after it.
async function historyThenLibrary(l: Awaited<ReturnType<typeof libs>>, historyRes: Response) {
  const { m, kv } = mapKV();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => (url.includes("history") ? historyRes : res(200, library, { etag: '"e1"' }))),
  );
  const hist = new l.PayloadCopy(kv, l.slotFor(A, "history"), l.historyOk);
  const lib = new l.PayloadCopy(kv, l.slotFor(A, "library"), l.libraryOk);
  expect(await hist.fetch("/api/search/history", A)).toBeNull();
  const body = await lib.fetch("/api/search/library", A);
  await drain();
  return { m, body };
}

describe("8349-2: clearThisBrowser ends the search copy for the page load", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", empty());
    vi.stubGlobal("sessionStorage", empty());
  });
  afterEach(() => vi.unstubAllGlobals());

  it("control: a plain 401 (no signed-out marker) clears nothing, and the library 200 is stored", async () => {
    const l = await libs();
    vi.stubGlobal("indexedDB", recordingIDB());
    const { m, body } = await historyThenLibrary(l, res(401, ""));
    expect(body).not.toBeNull();
    expect([...m.keys()].map((k) => JSON.parse(k)[2])).toEqual(["library"]);
  });

  it("a payload 200 landing after a signed-out 401 is not written back", async () => {
    const l = await libs();
    vi.stubGlobal("indexedDB", recordingIDB());
    const { m, body } = await historyThenLibrary(l, res(401, "", { [l.SIGNED_OUT_HEADER]: "1" }));
    expect(body).not.toBeNull(); // the page keeps the body in memory; only the browser copy is refused
    expect([...m.keys()]).toEqual([]);
  });

  it("a write after leaveForAnotherUser stores nothing", async () => {
    const l = await libs();
    vi.stubGlobal("indexedDB", recordingIDB());
    vi.stubGlobal("location", { reload: vi.fn() });
    const { m, kv } = mapKV();
    l.leaveForAnotherUser(A);
    await l.writeStored(kv, l.slotFor(A, "library"), "v1", library, '"e1"');
    expect([...m.keys()]).toEqual([]);
  });

  it("after a signed-out 401, a read or write opens nothing after the delete", async () => {
    const l = await libs();
    const idb = recordingIDB();
    vi.stubGlobal("indexedDB", idb);
    l.clearIfSignedOut(res(401, "", { [l.SIGNED_OUT_HEADER]: "1" }), A);
    const read = l.readStoredCopy(l.idbKV(A), l.slotFor(A, "history"), l.historyOk);
    const write = l.writeStored(l.idbKV(A), l.slotFor(A, "history"), "v1", library, '"e1"');
    await drain();
    expect(idb.log.filter(([, n]) => n === own)).toEqual([["delete", own]]);
    expect(await Promise.race([read, tick().then(() => "pending")])).toBeNull();
    expect(await Promise.race([write.then(() => "done"), tick().then(() => "pending")])).toBe("done");
  });
});
