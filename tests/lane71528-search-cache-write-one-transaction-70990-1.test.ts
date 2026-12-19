// Lane 71528, finding 70990-1 (lane 70990's review of lane 70989): writeStored listed the slot's keys, deleted
// the other versions and put its record as three IndexedDB transactions (src/lib/search-cache.ts, the
// writeStored body: `const others = (await kv.keys()).filter(...)`, `if (others.length) await kv.del(others);`,
// `await kv.put(key, ...)`), so two writes to one slot whose calls interleaved (keys, keys, del, del, put, put)
// each missed the other's record and the slot kept both versions, against :27 "One record per (userKey, epoch,
// kind, segment): a write deletes that slot's other versions." readStored then answers whichever keys()
// lists first. Two such writes: refetchHistory starting a new history request while the old one still
// downloads, or two Home tabs of one user. Decided by lane 71590 under Rem's Dec 18, 2:31 PM rule: do keys,
// del and put in one readwrite IndexedDB transaction (SearchKV.replace).
//
// Row 1 is lane 70990's probe P-g (its lane folder's lane70990-probe.test.ts), with the Map store's replace
// added: a replace runs to the end in one synchronous step, the way one IndexedDB transaction runs before or
// after another on the same store. Rows 2 and 3 run the real idbKV against serialIDB below, which models the
// ordering IndexedDB gives: an open answers a task later; a transaction's requests run a task later, in the
// order made, a request made in a success handler joining the same transaction; one transaction's requests
// all run before the next transaction's. It does not model a failed request aborting and rolling back its
// transaction, readonly transactions running together, version changes, a blocked open, or durability.
//
// [Lane 71603's port onto mu/deploy-p4a: this line stores no ETag (lane 7659 is main-only), so writeStored
// takes no etag argument and the read is readStored, which answers the body where main's readStoredCopy
// answers { body, etag }. Before the port this line's writeStored put first and deleted the other versions
// after, three transactions all the same.]
import { afterEach, describe, expect, it, vi } from "vitest";
import { historyOk, idbKV, readStored, slotFor, writeStored, type SearchKV } from "@/lib/search-cache";

const C = "cccccccccccc";
const hist = (v: string) =>
  `{"u":"${C}","v":"${v}","images":[],"albums":[],"sources":["s"],"tracks":[["t${v}","ar",-1,-1,200000]],"plays":[[0,${v},0]]}`;
const copy = (v: string) => JSON.parse(hist(v));
const versionsIn = (keys: Iterable<string>) =>
  [...keys].filter((k) => {
    const t = JSON.parse(k);
    return t[0] === C && t[1] === "0" && t[2] === "history" && t[3] === "all";
  }).map((k) => JSON.parse(k)[4] as string);

/** A Map store that logs each call. keys, del and put stay so the row also runs at the branch point. */
function loggedKV() {
  const map = new Map<string, unknown>();
  const log: string[] = [];
  const kv: SearchKV & { map: Map<string, unknown>; log: string[]; put: (k: string, v: unknown) => Promise<void> } = {
    map,
    log,
    keys: async () => (log.push("keys"), [...map.keys()]),
    get: async (k) => (log.push("get"), map.get(k)),
    put: async (k, v) => void (log.push("put"), map.set(k, v)),
    del: async (ks) => void (log.push("del"), ks.forEach((k) => map.delete(k))),
    clear: async () => void (log.push("clear"), map.clear()),
    replace: async (k, v, drop) => {
      log.push("replace");
      [...map.keys()].filter(drop).forEach((x) => map.delete(x));
      map.set(k, v);
    },
  };
  return kv;
}

type Rec = Record<string, unknown>;

/** One database, one object store; `txs` names each transaction's requests in the order they ran. */
function serialIDB() {
  const data = new Map<string, unknown>();
  const txs: string[][] = [];
  const db = {
    createObjectStore() {},
    close() {},
    transaction() {
      const tx: Rec = {};
      const reqs: [string, Rec, () => unknown][] = [];
      const req = (op: string, f: () => unknown) => {
        const r: Rec = {};
        reqs.push([op, r, f]);
        return r;
      };
      tx.objectStore = () => ({
        getAllKeys: () => req("getAllKeys", () => [...data.keys()]),
        get: (k: string) => req("get", () => data.get(k)),
        put: (v: unknown, k: string) => req("put", () => void data.set(k, v)),
        delete: (k: string) => req("delete", () => void data.delete(k)),
        clear: () => req("clear", () => data.clear()),
      });
      setTimeout(() => {
        const ran: string[] = [];
        txs.push(ran);
        // A request pushed by a success handler is picked up by this loop: it joins this transaction.
        for (const [op, r, f] of reqs) {
          ran.push(op);
          r.result = f();
          (r.onsuccess as (() => void) | undefined)?.();
        }
        (tx.oncomplete as (() => void) | undefined)?.();
      }, 0);
      return tx;
    },
  };
  return {
    data,
    txs,
    open() {
      const r: Rec = {};
      setTimeout(() => {
        r.result = db;
        (r.onsuccess as () => void)();
      }, 0);
      return r;
    },
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("70990-1: two overlapping writes to one slot leave one version", () => {
  it("P-g: two writes started together through a Map store leave one record, and the read answers it", async () => {
    const kv = loggedKV();
    await writeStored(kv, slotFor(C, "history"), "40", hist("40"));
    kv.log.length = 0;
    await Promise.all([
      writeStored(kv, slotFor(C, "history"), "41", hist("41")),
      writeStored(kv, slotFor(C, "history"), "42", hist("42")),
    ]);
    const left = versionsIn(kv.map.keys());
    expect(left).toHaveLength(1); // :27
    expect([copy("41"), copy("42")]).toContainEqual(
      await readStored(kv, slotFor(C, "history"), historyOk),
    );
  });

  it("idbKV: two writes started together leave one record, and the read answers the one that is left", async () => {
    const idb = serialIDB();
    vi.stubGlobal("indexedDB", idb);
    const kv = idbKV(C);
    await writeStored(kv, slotFor(C, "history"), "40", hist("40"));
    await Promise.all([
      writeStored(kv, slotFor(C, "history"), "41", hist("41")),
      writeStored(kv, slotFor(C, "history"), "42", hist("42")),
    ]);
    const left = versionsIn(idb.data.keys());
    expect(left).toHaveLength(1); // :27
    expect(await readStored(kv, slotFor(C, "history"), historyOk)).toEqual(copy(left[0]));
  });

  it("idbKV: a write over an older version lists, deletes and puts in one transaction", async () => {
    const idb = serialIDB();
    vi.stubGlobal("indexedDB", idb);
    const kv = idbKV(C);
    await writeStored(kv, slotFor(C, "history"), "40", hist("40"));
    idb.txs.length = 0;
    await writeStored(kv, slotFor(C, "history"), "41", hist("41"));
    expect(idb.txs).toEqual([["getAllKeys", "delete", "put"]]);
    expect(versionsIn(idb.data.keys())).toEqual(["41"]);
  });
});
