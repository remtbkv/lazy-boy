// Lane 70989, finding 70954-1 (found by lane 70954's seeded simulation): a writeStored whose put
// landed but whose next KV call failed (keys() or del()) left the slot holding two versions, and the
// next read could answer the version the write replaced. src/lib/search-cache.ts:22 "One record per
// (userKey, epoch, kind, segment): a write deletes that slot's other versions."; :145 "Store a
// validated body as the slot's last good copy, replacing any other version of it."; :34-35 "Every
// storage failure (private mode, quota, no IndexedDB) reads as a miss and is otherwise silent".
// writeStored put first and deleted the others after, inside one catch, and readStoredCopy answers the
// first current record keys() lists, so the leftover older version was a hit. Lane 70989 makes the
// write list and delete the slot's other versions before it puts, so a failure at any call leaves the
// previous copy or a miss. Row names and fault indexes count calls in the old order (put 0, keys 1,
// del 2); in the new order (keys 0, del 1, put 2) the same rows fail the put or the del. Lane 71528
// (finding 70990-1) runs the three as steps of one transaction (SearchKV.replace); plannedKV gates the
// steps in that order, and a failed put now leaves the previous copy, since its delete aborts with it. The three
// replay rows are the shrunk cases of lane 70954's seeded property P4 (its lane folder's
// tests/lane70954-sim.test.ts): seeds 70954 (case 3), 1215 (case 2), 8675309 (case 8). The
// two-other-versions row is lane 70989's: no other row had a slot holding more than one other version,
// so a write that deleted only a lone other version passed them all.
import { describe, expect, it } from "vitest";
import { libraryOk, historyOk, readStoredCopy, slotFor, writeStored, type SearchKV } from "@/lib/search-cache";

/** A Map store whose n-th call (0-based, counted from `arm()`) rejects; `log` names each call since `arm()`. */
function plannedKV() {
  const map = new Map<string, unknown>();
  const log: string[] = [];
  let call = 0;
  let fail: number[] = [];
  const gate = (op: string) => {
    log.push(op);
    return fail.includes(call++);
  };
  const kv: SearchKV & { map: Map<string, unknown>; log: string[]; arm: (f: number[]) => void } = {
    map,
    log,
    arm: (f) => {
      call = 0;
      fail = f;
      log.length = 0;
    },
    keys: () => (gate("keys") ? Promise.reject(new Error("private mode")) : Promise.resolve([...map.keys()])),
    get: (k) => (gate("get") ? Promise.reject(new Error("private mode")) : Promise.resolve(map.get(k))),
    // Lane 71528 (finding 70990-1): one transaction. Its keys, del and put steps are gated and logged as the
    // three calls were, and a step that fails rejects with nothing applied (the transaction aborts).
    replace: (k, v, drop) => {
      if (gate("keys")) return Promise.reject(new Error("private mode"));
      const gone = [...map.keys()].filter(drop);
      if (gone.length && gate("del")) return Promise.reject(new Error("private mode"));
      if (gate("put")) return Promise.reject(new Error("QuotaExceededError"));
      gone.forEach((x) => map.delete(x));
      return Promise.resolve(void map.set(k, v));
    },
    del: (ks) => (gate("del") ? Promise.reject(new Error("private mode")) : Promise.resolve(ks.forEach((k) => map.delete(k)))),
    clear: () => (gate("clear") ? Promise.reject(new Error("private mode")) : Promise.resolve(map.clear())),
  };
  return kv;
}
const slotRecords = (kv: { map: Map<string, unknown> }, uid: string, kind: string) =>
  [...kv.map.keys()].filter((k) => {
    const t = JSON.parse(k);
    return t[0] === uid && t[1] === "0" && t[2] === kind && t[3] === "all";
  });

const A = "aaaaaaaaaaaa";
const lib = (v: string, name: string) => ({ u: A, v, images: ["i"], albums: ["a"], playlists: ["p"], tracks: [[name, "ar", 0, 0, [0]]] });

describe("70954-1: a write that fails after its put leaves two versions in one slot", () => {
  it("control: with every call answering, the write leaves one record and the read answers it", async () => {
    const kv = plannedKV();
    await writeStored(kv, slotFor(A, "library"), "41", JSON.stringify(lib("41", "old")), '"E41"');
    await writeStored(kv, slotFor(A, "library"), "42", JSON.stringify(lib("42", "new")), '"E42"');
    expect(slotRecords(kv, A, "library")).toHaveLength(1);
    expect(await readStoredCopy(kv, slotFor(A, "library"), libraryOk)).toEqual({ body: lib("42", "new"), etag: '"E42"' });
  });

  // Lane 71000, finding 70990-2 (lane 70990's probe P-b): writeStored's filter skips the key it is about
  // to write (src/lib/search-cache.ts:161 `k !== key`). Without that test a same-version rewrite lists and
  // deletes its own record before the put, so a failed put turns the copy into a miss and every
  // same-version write costs an extra del; no other row rewrites a version the slot already holds.
  it("the slot holds only the written version: the rewrite lists, puts, deletes nothing, and leaves one record", async () => {
    const kv = plannedKV();
    await writeStored(kv, slotFor(A, "library"), "41", JSON.stringify(lib("41", "old")), '"E41a"');
    kv.arm([]);
    await writeStored(kv, slotFor(A, "library"), "41", JSON.stringify(lib("41", "new")), '"E41b"');
    expect(kv.log).toEqual(["keys", "put"]);
    expect(slotRecords(kv, A, "library")).toHaveLength(1); // :22
    expect(await readStoredCopy(kv, slotFor(A, "library"), libraryOk)).toEqual({ body: lib("41", "new"), etag: '"E41b"' });
  });

  it("two other versions in the slot (an older shape and an older version): a write deletes both", async () => {
    const kv = plannedKV();
    kv.map.set(JSON.stringify([A, "0", "library", "all", "40", "v0"]), { u: A, text: JSON.stringify(lib("40", "oldest")) });
    kv.map.set(JSON.stringify([A, "0", "library", "all", "41", "v1"]), { u: A, text: JSON.stringify(lib("41", "old")), etag: '"E41"' });
    await writeStored(kv, slotFor(A, "library"), "42", JSON.stringify(lib("42", "new")), '"E42"');
    expect(slotRecords(kv, A, "library")).toHaveLength(1); // :22
    expect(await readStoredCopy(kv, slotFor(A, "library"), libraryOk)).toEqual({ body: lib("42", "new"), etag: '"E42"' });
  });

  it("del() failing after the put: the next read answers the replaced version, not the written one or a miss", async () => {
    const kv = plannedKV();
    await writeStored(kv, slotFor(A, "library"), "41", JSON.stringify(lib("41", "old")), '"E41"');
    kv.arm([2]); // put (0), keys (1), del (2)
    await writeStored(kv, slotFor(A, "library"), "42", JSON.stringify(lib("42", "new")), '"E42"');
    kv.arm([]);
    expect(slotRecords(kv, A, "library").length).toBeLessThanOrEqual(1); // :22
    const got = await readStoredCopy(kv, slotFor(A, "library"), libraryOk);
    // Lane 71528 (70990-1): the failed put aborts the one transaction, so its delete never lands and the
    // previous copy stays, where three transactions left a miss.
    expect(got).toEqual({ body: lib("41", "old"), etag: '"E41"' }); // :145, :34-35
  });

  it("seed 70954 case 3 (shrunk): an older record, then a write whose keys() fails after the put", async () => {
    const B = "bbbbbbbbbbbb";
    const kv = plannedKV();
    kv.map.set(JSON.stringify([B, "0", "library", "all", "670", "v1"]), {
      u: B,
      text: '{"u":"bbbbbbbbbbbb","v":"670","images":["i"],"albums":["a"],"playlists":["p"],"tracks":[["t31323","ar",0,0,[0]]]}',
      etag: '"P3"',
    });
    kv.arm([1]);
    await writeStored(kv, slotFor(B, "library"), "907", '{"u":7,"v":"907","images":["i"],"albums":["a"],"playlists":["p"],"tracks":[["t31325","ar",0,0,[0]]]}', '"E16"');
    kv.arm([]);
    expect(slotRecords(kv, B, "library").length).toBeLessThanOrEqual(1);
  });

  it("seed 1215 case 2 (shrunk): two writes, the second's del() fails", async () => {
    const C = "cccccccccccc";
    const kv = plannedKV();
    await writeStored(kv, slotFor(C, "history"), "99", '{"u":"cccccccccccc","v":"99","images":[],"albums":[],"sources":["s"],"tracks":[],"plays":[]}');
    kv.arm([2]);
    await writeStored(
      kv,
      slotFor(C, "history"),
      "",
      '{"u":"cccccccccccc","v":"","images":[],"albums":[],"sources":["s"],"tracks":[["n","ar",0,0]],"plays":[[0,29000520,0]]}',
      '"E11"',
    );
    kv.arm([]);
    expect(slotRecords(kv, C, "history").length).toBeLessThanOrEqual(1);
  });

  it("seed 8675309 case 8 (shrunk): an older record, then a write whose del() fails", async () => {
    const C = "cccccccccccc";
    const kv = plannedKV();
    kv.map.set(JSON.stringify([C, "0", "history", "all", "41", "v3"]), {
      u: C,
      text: '{"u":"cccccccccccc","v":"41","images":["i"],"albums":["a"],"playlists":["p"],"tracks":[["t62240","ar",0,0,[0]]]}',
      etag: '"bad"',
    });
    kv.arm([2]);
    await writeStored(
      kv,
      slotFor(C, "history"),
      "100",
      '{"u":"cccccccccccc","v":"100","images":[],"albums":[],"sources":["s"],"tracks":[["t62243","ar",-1,-1,200000]],"plays":[[0,29000560,0]]}',
      null,
    );
    kv.arm([]);
    expect(slotRecords(kv, C, "history").length).toBeLessThanOrEqual(1);
  });

  it("history twin of the del() row: the read answers the replaced history body", async () => {
    const C = "cccccccccccc";
    const kv = plannedKV();
    const older = '{"u":"cccccccccccc","v":"41","images":[],"albums":[],"sources":["s"],"tracks":[["t1","ar",-1,-1,200000]],"plays":[[0,1,0]]}';
    const written = '{"u":"cccccccccccc","v":"100","images":[],"albums":[],"sources":["s"],"tracks":[["t62243","ar",-1,-1,200000]],"plays":[[0,29000560,0]]}';
    await writeStored(kv, slotFor(C, "history"), "41", older, '"E41"');
    kv.arm([2]);
    await writeStored(kv, slotFor(C, "history"), "100", written, null);
    kv.arm([]);
    const got = await readStoredCopy(kv, slotFor(C, "history"), historyOk);
    // Lane 71528 (70990-1): the failed put aborts the one transaction and the replaced body stays.
    expect(got).toEqual({ body: JSON.parse(older), etag: '"E41"' });
  });
});
