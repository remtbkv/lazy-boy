// The browser's copy of Home's two search payloads (docs/STORE_MIGRATION.md §10, phase E).
//
// Search matches in the browser once both payloads are in memory; what a visit waited on was the
// download, which the history half repeats after every new play. So the last good body of each
// half is kept in IndexedDB, Home builds its searchable set from it before the network answers,
// and the fresh pair replaces it when it lands (den-home.tsx, loadIndex).
//
// Each user has their own database, `userStorageName(uid, "lb-search")`, and the sign-out form
// and the signed-out 401 delete every user's (user-storage.ts clearThisBrowser).
// A record's KEY is the tuple (userKey, epoch, kind, segment, version, shape), JSON-encoded:
//   userKey  the uid the (app) layout renders (multi-user Phase 1; components/user-context.tsx).
//            It is stamped on the record too. A key with any other user in it clears the whole
//            store; a record stamped with another user is dropped, and so is a body whose `u`
//            is not this user (PLAN §6.2 layer 6, T7).
//   epoch    the store epoch (multi-user PLAN §4.5). "0" until that exists.
//   segment  "all": one body per kind today. P3's monthly history segments are the reason the
//            dimension is here, so that change needs no second migration of browser data.
//            A history segment (history-segments.ts) is a `YYYY-MM` month or `catalog`, one record
//            each, version `<epoch>.<version>`, shape HISTORY_SEGMENT_SHAPE; dropUnlistedSegments
//            deletes the records of segments the manifest no longer lists.
//   version  the body's own `v` (the server's content version), "" when it had none.
//   shape    the payload format THIS build reads (search-shape.ts). An older build's record is a
//            miss and is deleted, the same rule the Data Cache key and the ETag follow (GOTCHAS:
//            "The Data Cache OUTLIVES THE DEPLOY").
// One record per (userKey, epoch, kind, segment): a write deletes that slot's other versions.
//
// The body is stored as the response TEXT, which is what the network path already holds; a read
// parses it and runs the same validators as that path (fetchPayload), and a body that fails them is
// deleted. Measured 2026-10-16 in headless Chromium on the M-series Mac with production's bodies
// (library 807,930 B, history 1,797,528 B as UTF-8): put() holds the main thread 1.7 ms / 3.7 ms
// (median of 5), 7.3 / 15.4 ms at 4x CPU throttle, which is why each half gets its own transaction
// (both in one: 22 ms at 4x, over a 60 Hz frame). Putting the parsed history object instead cost
// about the same (4.8 ms), so text is a simplicity choice, not a speed one. Every storage failure (private mode, quota, no IndexedDB) reads as a
// miss and is otherwise silent: the page then behaves exactly as it did before this existed.
import { isSegmentKey, type HistoryManifest } from "@/lib/history-segments";
import { HISTORY_INDEX_SHAPE, HISTORY_SEGMENT_SHAPE, LIBRARY_INDEX_SHAPE } from "@/lib/search-shape";
import { bodyIsFor, userStorageName } from "@/lib/user-storage";

export type Kind = "library" | "history";
export type Slot = { userKey: string; epoch: string; kind: Kind; segment: string; shape: string };

/** The storage the module needs; IndexedDB in the browser (idbKV), a Map in the tests. */
export interface SearchKV {
  keys(): Promise<string[]>;
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  del(keys: string[]): Promise<void>;
  clear(): Promise<void>;
}

type Stored = { u: string; text: string };

const STORE_EPOCH = "0";
const SEGMENT = "all";

/** A kind's slot: the single body ("all"), or one history segment. */
export function slotFor(userKey: string, kind: Kind, segment: string = SEGMENT): Slot {
  return {
    userKey,
    epoch: STORE_EPOCH,
    kind,
    segment,
    shape:
      kind === "library" ? LIBRARY_INDEX_SHAPE : segment === SEGMENT ? HISTORY_INDEX_SHAPE : HISTORY_SEGMENT_SHAPE,
  };
}

type Tuple = [userKey: string, epoch: string, kind: string, segment: string, version: string, shape: string];

const encode = (s: Slot, version: string | null) =>
  JSON.stringify([s.userKey, s.epoch, s.kind, s.segment, String(version ?? ""), s.shape] satisfies Tuple);

function decode(key: string): Tuple | null {
  try {
    const t: unknown = JSON.parse(key);
    return Array.isArray(t) && t.length === 6 && t.every((x) => typeof x === "string") ? (t as Tuple) : null;
  } catch {
    return null;
  }
}

/** The network path's checks (den-home.tsx fetchPayload), shared so a stored body passes exactly
 *  what a fresh one must. A 200 is not "a payload this build can read" (GOTCHAS). */
type Shaped = { tracks?: unknown; plays?: unknown } | null | undefined;
const fiveSlot = (tracks: unknown[]) => !tracks.length || (tracks[0] as unknown[])?.length >= 5;
export const libraryOk = (d: unknown): boolean => {
  const p = d as Shaped;
  return Array.isArray(p?.tracks) && fiveSlot(p.tracks);
};
// 5, not 4: a v1 history body (no durationMs) would derive days with an empty Length column.
export const historyOk = (d: unknown): boolean => {
  const p = d as Shaped;
  return Array.isArray(p?.tracks) && Array.isArray(p?.plays) && fiveSlot(p.tracks);
};
// A history segment (HistorySegment): its key, version and count, five-slot tracks, and four-slot plays
// (the listened seconds in the fourth), so a single body or another shape is no segment.
export const segmentOk = (d: unknown): boolean => {
  if (!historyOk(d)) return false;
  const p = d as { seg?: unknown; v?: unknown; n?: unknown; plays: unknown[] };
  return (
    typeof p.seg === "string" &&
    typeof p.v === "string" &&
    typeof p.n === "number" &&
    (!p.plays.length || (p.plays[0] as unknown[])?.length === 4)
  );
};

/** The slot's last good body, or null. Clears the store when it holds another user's key. */
export async function readStored<T>(kv: SearchKV, slot: Slot, ok: (d: unknown) => boolean): Promise<T | null> {
  try {
    const keys = await kv.keys();
    const decoded = keys.map((k) => [k, decode(k)] as const);
    if (decoded.some(([, t]) => !t || t[0] !== slot.userKey)) {
      await kv.clear();
      return null;
    }
    // Same user, kind and segment: the one record this slot may hold, or one an older build
    // (shape) or another store epoch wrote, which nothing will read again.
    const mine = decoded.filter(([, t]) => t![2] === slot.kind && t![3] === slot.segment);
    const stale = mine.filter(([, t]) => t![1] !== slot.epoch || t![5] !== slot.shape).map(([k]) => k);
    if (stale.length) await kv.del(stale);
    const hit = mine.find(([k]) => !stale.includes(k));
    if (!hit) return null;
    const rec = (await kv.get(hit[0])) as Stored | undefined;
    let body: unknown = null;
    if (rec?.u === slot.userKey && typeof rec.text === "string") {
      try {
        body = JSON.parse(rec.text);
      } catch {
        body = null;
      }
    }
    if (!bodyIsFor(body, slot.userKey) || !ok(body)) {
      await kv.del([hit[0]]);
      return null;
    }
    return body as T;
  } catch {
    return null;
  }
}

/** Set by clearStored, the sign-out form's: a body Home was still fetching when the form
 *  submitted lands after the clear, and must not put the copy back. For the rest of this page
 *  load; signing in again is a full navigation (the OAuth round trip). */
let ended = false;

/** Store a validated body as the slot's last good copy, replacing any other version of it. */
export async function writeStored(kv: SearchKV, slot: Slot, version: string | null, text: string): Promise<void> {
  if (ended) return;
  try {
    const key = encode(slot, version);
    await kv.put(key, { u: slot.userKey, text } satisfies Stored);
    const others = (await kv.keys()).filter((k) => {
      const t = decode(k);
      return k !== key && t?.[0] === slot.userKey && t[1] === slot.epoch && t[2] === slot.kind && t[3] === slot.segment;
    });
    if (others.length) await kv.del(others);
  } catch {
    /* quota / private mode: the next visit downloads, as before phase E */
  }
}

/** Delete this user's history segment records whose segment the manifest no longer lists (a month
 *  emptied, a restore). The single bodies ("all") and the library are not segments and stay. */
export async function dropUnlistedSegments(kv: SearchKV, userKey: string, manifest: HistoryManifest): Promise<void> {
  try {
    const listed = new Set(manifest.segments.map(([seg]) => seg));
    const gone = (await kv.keys()).filter((k) => {
      const t = decode(k);
      return t?.[0] === userKey && t[2] === "history" && isSegmentKey(t[3]) && !listed.has(t[3]);
    });
    if (gone.length) await kv.del(gone);
  } catch {
    /* nothing reachable: the records stay until the next visit */
  }
}

export async function clearStored(kv: SearchKV): Promise<void> {
  ended = true;
  try {
    await kv.clear();
  } catch {
    /* nothing stored, or nothing reachable */
  }
}

// ---- IndexedDB -----------------------------------------------------------------------------
// One database per user, one object store, out-of-line string keys. A connection is opened per
// operation and closed when its transaction completes, so nothing holds the database open (a held
// connection would block a version change from another tab, and the sign-out delete).
const OBJECTS = "payloads";

function openDb(uid: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(userStorageName(uid, "lb-search"), 1);
    req.onupgradeneeded = () => req.result.createObjectStore(OBJECTS);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error("indexedDB open blocked"));
  });
}

function run<T>(uid: string, mode: IDBTransactionMode, op: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T> {
  return openDb(uid).then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        let result: T;
        try {
          const tx = db.transaction(OBJECTS, mode);
          const req = op(tx.objectStore(OBJECTS));
          if (req) req.onsuccess = () => (result = req.result);
          tx.oncomplete = () => {
            db.close();
            resolve(result);
          };
          tx.onerror = tx.onabort = () => {
            db.close();
            reject(tx.error);
          };
        } catch (e) {
          db.close();
          reject(e);
        }
      }),
  );
}

/** The page user's database. */
export function idbKV(uid: string): SearchKV {
  return {
    keys: () => run(uid, "readonly", (s) => s.getAllKeys()).then((ks) => ks.map(String)),
    get: (key) => run(uid, "readonly", (s) => s.get(key)),
    put: (key, value) => run(uid, "readwrite", (s) => void s.put(value, key)),
    del: (keys) => run(uid, "readwrite", (s) => keys.forEach((k) => s.delete(k))),
    clear: () => run(uid, "readwrite", (s) => void s.clear()),
  };
}
