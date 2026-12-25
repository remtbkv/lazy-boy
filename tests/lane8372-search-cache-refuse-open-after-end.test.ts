// Lane 8372, finding 8349-1 (lane 8349's review of 3ce6e8c): a Home read or write of the search copy
// (src/lib/search-cache.ts) still running when the sign-out form submits opened `lb-search@<uid>` again after
// clearThisBrowser's delete. Each kv call is its own open (openDb), and `ended` was checked once, at the start
// of writeStored, never where the database is opened. The chain's first open was queued ahead of the delete;
// its next one (keys() after put, get() after keys()) came after it and created an empty database that nothing
// deleted again. Now openDb refuses every open once `ended` is set, and clearStored issues its own clear first.
// The form is a client component, so its two calls are read from chrome.tsx and replayed in that order, as in
// lane 8339's test, against a fake IndexedDB that runs one name's requests in the order made, opens
// connections, runs a transaction's requests a task later, and makes a delete wait until every connection to
// the name has closed. `ended` is module state, so every row imports the modules fresh.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const own = `lb-search@${A}`;
const tick = () => new Promise((r) => setTimeout(r, 0));
const drain = async () => {
  for (let i = 0; i < 60; i++) await tick();
};
const empty = () => ({ length: 0, key: () => null, removeItem: () => {} });

type Log = [op: "open" | "delete", name: string][];

function drivenIDB(initial: Record<string, Map<string, unknown>>) {
  const dbs = new Map(Object.entries(initial));
  const tails = new Map<string, Promise<void>>();
  const conns = new Map<string, number>();
  const waiters = new Map<string, (() => void)[]>();
  const log: Log = [];
  const enqueue = (name: string, fn: () => Promise<void>) => {
    tails.set(name, (tails.get(name) ?? Promise.resolve()).then(fn));
  };
  const closed = (name: string) =>
    (conns.get(name) ?? 0) === 0 ? Promise.resolve() : new Promise<void>((r) => waiters.get(name)!.push(r));
  const makeDb = (name: string) => ({
    createObjectStore() {},
    close() {
      conns.set(name, conns.get(name)! - 1);
      if (conns.get(name) === 0) for (const w of waiters.get(name)!.splice(0)) w();
    },
    transaction() {
      const tx: Record<string, unknown> = {};
      const ops: (() => void)[] = [];
      const r = (f: () => unknown) => {
        const req: Record<string, unknown> = {};
        ops.push(() => {
          req.result = f();
          (req.onsuccess as (() => void) | undefined)?.();
        });
        return req;
      };
      tx.objectStore = () => {
        const data = dbs.get(name)!;
        return {
          getAllKeys: () => r(() => [...data.keys()]),
          get: (k: string) => r(() => data.get(k)),
          put: (v: unknown, k: string) => r(() => void data.set(k, v)),
          delete: (k: string) => r(() => void data.delete(k)),
          clear: () => r(() => data.clear()),
        };
      };
      setTimeout(() => {
        for (const op of ops) op();
        (tx.oncomplete as (() => void) | undefined)?.();
      }, 0);
      return tx;
    },
  });
  return {
    log,
    exists: (name: string) => dbs.has(name),
    data: (name: string) => dbs.get(name),
    open(name: string) {
      log.push(["open", name]);
      const req: Record<string, unknown> = {};
      enqueue(name, async () => {
        await tick();
        const created = !dbs.has(name);
        if (created) dbs.set(name, new Map());
        conns.set(name, (conns.get(name) ?? 0) + 1);
        if (!waiters.has(name)) waiters.set(name, []);
        req.result = makeDb(name);
        if (created) (req.onupgradeneeded as (() => void) | undefined)?.();
        (req.onsuccess as (() => void) | undefined)?.();
      });
      return req;
    },
    deleteDatabase(name: string) {
      log.push(["delete", name]);
      const req: Record<string, unknown> = {};
      enqueue(name, async () => {
        await tick();
        if (!waiters.has(name)) waiters.set(name, []);
        await closed(name);
        dbs.delete(name);
        (req.onsuccess as (() => void) | undefined)?.();
      });
      return req;
    },
    databases: () => Promise.resolve([...dbs.keys()].map((name) => ({ name }))),
  };
}

// The sign-out form's two calls, in chrome.tsx's order.
function signOutFormCalls(): string[] {
  const src = fs.readFileSync(path.resolve(__dirname, "..", "src/app/(app)/chrome.tsx"), "utf8");
  const body = src.match(/await logout\(data\)[\s\S]*?\}\}\s*onSubmit=\{\(\) => \{([\s\S]*?)\}\}/)?.[1] ?? "";
  return [...body.matchAll(/clearThisBrowser\(uid\)|clearStored\(idbKV\(uid\)\)/g)].map((m) => m[0]);
}

async function libs() {
  vi.resetModules();
  const us = await import("@/lib/user-storage");
  const sc = await import("@/lib/search-cache");
  return { ...us, ...sc };
}

type Libs = Awaited<ReturnType<typeof libs>>;

function runSignOutForm(l: Libs, uid: string) {
  for (const call of signOutFormCalls()) {
    if (call === "clearThisBrowser(uid)") l.clearThisBrowser(uid);
    else void l.clearStored(l.idbKV(uid));
  }
}

// One valid history record under the slot's real key, so a read goes keys() then get().
function seeded(l: Libs, userKey = A) {
  const s = l.slotFor(userKey, "history");
  const key = JSON.stringify([userKey, s.epoch, s.kind, s.segment, "v0", s.shape]);
  const text = JSON.stringify({ u: userKey, v: "v0", tracks: [], plays: [] });
  return { "lb-search": new Map(), [own]: new Map<string, unknown>([[key, { u: userKey, text, etag: '"e0"' }]]) };
}

const body = (v: string) => JSON.stringify({ u: A, v, tracks: [], plays: [] });

describe("8349-1: a search-copy read or write running at the sign-out submit leaves no lb-search@<uid> behind", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", empty());
    vi.stubGlobal("sessionStorage", empty());
  });
  afterEach(() => vi.unstubAllGlobals());

  it("control: a write with no sign-out still stores the copy and replaces the old version", async () => {
    const l = await libs();
    const idb = drivenIDB(seeded(l));
    vi.stubGlobal("indexedDB", idb);
    await l.writeStored(l.idbKV(A), l.slotFor(A, "history"), "v1", body("v1"), '"e1"');
    await drain();
    const keys = [...idb.data(own)!.keys()].map((k) => JSON.parse(k)[4]);
    expect(keys).toEqual(["v1"]);
    const copy = await l.readStoredCopy(l.idbKV(A), l.slotFor(A, "history"), l.historyOk);
    expect(copy?.etag).toBe('"e1"');
  });

  it("control: with nothing in flight, the form's clear still opens the database and it ends deleted", async () => {
    const l = await libs();
    const idb = drivenIDB(seeded(l));
    vi.stubGlobal("indexedDB", idb);
    runSignOutForm(l, A);
    await drain();
    expect(idb.log.filter(([, n]) => n === own)).toEqual([
      ["open", own],
      ["delete", own],
    ]);
    expect(idb.exists(own)).toBe(false);
    expect(idb.exists("lb-search")).toBe(false);
  });

  it("a Home write in flight at the submit (writeStored)", async () => {
    const l = await libs();
    const idb = drivenIDB(seeded(l));
    vi.stubGlobal("indexedDB", idb);
    const write = l.writeStored(l.idbKV(A), l.slotFor(A, "history"), "v1", body("v1"), '"e1"');
    runSignOutForm(l, A);
    await write;
    await drain();
    expect(idb.log.filter(([, n]) => n === own).map(([op]) => op)).toContain("delete");
    expect(idb.exists(own)).toBe(false);
  });

  it("Home's mount read in flight at the submit (readStoredCopy)", async () => {
    const l = await libs();
    const idb = drivenIDB(seeded(l));
    vi.stubGlobal("indexedDB", idb);
    const read = l.readStoredCopy(l.idbKV(A), l.slotFor(A, "history"), l.historyOk);
    runSignOutForm(l, A);
    expect(await read).toBeNull();
    await drain();
    expect(idb.exists(own)).toBe(false);
  });

  it("a mount read in flight that finds another user's key: its clear is refused too", async () => {
    const l = await libs();
    const idb = drivenIDB(seeded(l, B));
    vi.stubGlobal("indexedDB", idb);
    const read = l.readStoredCopy(l.idbKV(A), l.slotFor(A, "history"), l.historyOk);
    runSignOutForm(l, A);
    expect(await read).toBeNull();
    await drain();
    expect(idb.exists(own)).toBe(false);
  });

  it("after the submit, a later read or write opens nothing", async () => {
    const l = await libs();
    const idb = drivenIDB(seeded(l));
    vi.stubGlobal("indexedDB", idb);
    runSignOutForm(l, A);
    await drain();
    const opens = idb.log.length;
    expect(await l.readStoredCopy(l.idbKV(A), l.slotFor(A, "history"), l.historyOk)).toBeNull();
    await l.writeStored(l.idbKV(A), l.slotFor(A, "history"), "v1", body("v1"), '"e1"');
    await drain();
    expect(idb.log.length).toBe(opens);
    expect(idb.exists(own)).toBe(false);
  });
});
