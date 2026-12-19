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
//   epoch    the store epoch (multi-user PLAN §4.5): a history segment's is the manifest's (lane 71486,
//            Codex review item 10), so a restored store's records are deleted on the next read; the
//            single bodies' stays "0", which Home has no epoch for when the manifest read fails.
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
import { isSegmentKey, segmentOfMinute, SEGMENT_CATALOG, type HistoryManifest } from "@/lib/history-segments";
import { HISTORY_INDEX_SHAPE, HISTORY_SEGMENT_SHAPE, LIBRARY_INDEX_SHAPE, SEARCH_SET_SHAPE } from "@/lib/search-shape";
import { bodyIsFor, userStorageName } from "@/lib/user-storage";

// "set" is Home's built search set (home/search-set.ts, lane 71793): one record, segment "all", read at mount so a
// repeat visit searches without parsing, merging and building the two halves first. The segment read
// (readStoredSegments) and dropUnlistedSegments touch only "history" records, so they leave it be.
export type Kind = "library" | "history" | "set";
export type Slot = { userKey: string; epoch: string; kind: Kind; segment: string; shape: string };

/** The storage the module needs; IndexedDB in the browser (idbKV), a Map in the tests. */
export interface SearchKV {
  keys(): Promise<string[]>;
  get(key: string): Promise<unknown>;
  /** In one readwrite transaction: list the keys, delete each one `drop` selects, put `value` at `key`. */
  replace(key: string, value: unknown, drop: (key: string) => boolean): Promise<void>;
  del(keys: string[]): Promise<void>;
  clear(): Promise<void>;
}

// `n` is a history segment's play count (HistorySegment.n), so the mount can plan without parsing the text.
type Stored = { u: string; text: string; n?: number };

const STORE_EPOCH = "0";
const SEGMENT = "all";

/** A kind's slot: the single body ("all"), or one history segment (under the manifest's epoch). */
export function slotFor(userKey: string, kind: Kind, segment: string = SEGMENT, epoch: string = STORE_EPOCH): Slot {
  return {
    userKey,
    epoch,
    kind,
    segment,
    shape:
      kind === "library"
        ? LIBRARY_INDEX_SHAPE
        : kind === "set"
          ? SEARCH_SET_SHAPE
          : segment === SEGMENT
            ? HISTORY_INDEX_SHAPE
            : HISTORY_SEGMENT_SHAPE,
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

/** The version number of a segment `v` (`<epoch>.<version>`) when its epoch is `epoch`, else null. */
export function segmentVersion(v: string, epoch: string): number | null {
  const dot = v.lastIndexOf(".");
  if (dot < 0 || v.slice(0, dot) !== epoch || !/^\d+$/.test(v.slice(dot + 1))) return null;
  return Number(v.slice(dot + 1));
}

/** A segment body this page may store or merge (lane 71486, Codex review item 10): segmentOk, this user's,
 *  the segment asked for, the manifest's epoch at version `minVersion` or newer, and every tuple reference inside
 *  its own tables (a month's plays inside that month). A body that fails is no body, as in fetchPayload. */
export function segmentBodyOk(d: unknown, uid: string, seg: string, epoch: string, minVersion: number): boolean {
  if (!segmentOk(d) || !bodyIsFor(d, uid)) return false;
  const b = d as {
    seg: string; v: string; n: number; images: string[]; albums: string[]; sources: string[];
    tracks: unknown[][]; plays: unknown[][];
  };
  const ver = segmentVersion(b.v, epoch);
  if (b.seg !== seg || ver === null || ver < minVersion) return false;
  const strings = (a: unknown) => Array.isArray(a) && a.every((x) => typeof x === "string");
  if (!strings(b.images) || !strings(b.albums) || !strings(b.sources)) return false;
  if (!Number.isInteger(b.n) || b.n < b.plays.length) return false;
  const idx = (i: unknown, len: number) => Number.isInteger(i) && (i as number) >= -1 && (i as number) < len;
  const tracksOk = b.tracks.every(
    (t) =>
      t.length === 5 &&
      typeof t[0] === "string" &&
      typeof t[1] === "string" &&
      idx(t[2], b.images.length) &&
      idx(t[3], b.albums.length) &&
      typeof t[4] === "number",
  );
  if (!tracksOk) return false;
  const month = seg !== SEGMENT_CATALOG;
  return b.plays.every(
    (p) =>
      p.length === 4 &&
      Number.isInteger(p[0]) &&
      (p[0] as number) >= 0 &&
      (p[0] as number) < b.tracks.length &&
      Number.isInteger(p[1]) &&
      idx(p[2], b.sources.length) &&
      Number.isInteger(p[3]) &&
      (p[3] as number) >= 0 &&
      (!month || segmentOfMinute(p[1] as number) === seg),
  );
}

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

/** Store a validated body as the slot's last good copy, replacing any other version of it.
 *  `n` is a history segment's play count, stored beside its text (P3, lane 71486). */
export async function writeStored(
  kv: SearchKV,
  slot: Slot,
  version: string | null,
  text: string,
  n?: number,
): Promise<void> {
  if (ended) return;
  try {
    const key = encode(slot, version);
    // List, delete and put in one transaction, so a failure at any step leaves the previous copy, and
    // two writes to the slot run one after the other, never two versions in the slot (a read answers
    // the first one keys() lists; findings 70954-1, 70990-1).
    const record = { u: slot.userKey, text, ...(n !== undefined ? { n } : {}) } satisfies Stored;
    await kv.replace(key, record, (k) => {
      const t = decode(k);
      return k !== key && t?.[0] === slot.userKey && t[1] === slot.epoch && t[2] === slot.kind && t[3] === slot.segment;
    });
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

/** A stored history segment as the mount plans with it: the key's version, the record's `n`, the unparsed text. */
export type StoredSegmentText = { seg: string; v: string; n: number; text: string };

/** Home's mount read of the history segments (lane 71486): one keys() call. A key naming another user clears the
 *  store (as readStored). This user's single history body is deleted (Home reads segments while a manifest
 *  rides the page), and so are segment records of another epoch or shape or a segment the manifest does not list;
 *  every other segment record is returned with its version and `n`, its text left for the idle parse. A record
 *  stamped with another user, or without `n`, is deleted. The library and anything unreadable stay as they are. */
export async function readStoredSegments(
  kv: SearchKV,
  userKey: string,
  manifest: HistoryManifest,
): Promise<StoredSegmentText[]> {
  try {
    const decoded = (await kv.keys()).map((k) => [k, decode(k)] as const);
    if (decoded.some(([, t]) => !t || t[0] !== userKey)) {
      await kv.clear();
      return [];
    }
    const listed = new Set(manifest.segments.map(([s]) => s));
    const drop: string[] = [];
    const keep = new Map<string, [string, Tuple]>();
    for (const [k, t] of decoded) {
      if (t![2] !== "history") continue;
      if (t![3] === SEGMENT) drop.push(k);
      else if (!isSegmentKey(t![3])) continue;
      else if (t![1] !== manifest.epoch || t![5] !== HISTORY_SEGMENT_SHAPE || !listed.has(t![3]) || keep.has(t![3]))
        drop.push(k);
      else keep.set(t![3], [k, t!]);
    }
    if (drop.length) await kv.del(drop);
    const out: StoredSegmentText[] = [];
    for (const [k, t] of keep.values()) {
      const rec = (await kv.get(k)) as Stored | undefined;
      if (rec?.u === userKey && typeof rec.text === "string" && typeof rec.n === "number")
        out.push({ seg: t[3], v: t[4], n: rec.n, text: rec.text });
      else await kv.del([k]);
    }
    return out;
  } catch {
    return [];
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
    // The put waits for the key list inside the same transaction, so no other write lands in between.
    replace: (key, value, drop) =>
      run(uid, "readwrite", (s) => {
        const listed = s.getAllKeys();
        listed.onsuccess = () => {
          listed.result.map(String).filter(drop).forEach((k) => s.delete(k));
          s.put(value, key);
        };
      }),
    del: (keys) => run(uid, "readwrite", (s) => keys.forEach((k) => s.delete(k))),
    clear: () => run(uid, "readwrite", (s) => void s.clear()),
  };
}
