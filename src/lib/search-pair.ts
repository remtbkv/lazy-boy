// Home's two search payload requests and the refresh that patches the history half, extracted
// from den-home's loadIndex/doRefresh so the race between them is a known-answer test (lane
// 7643, audit finding F3). Holds the request refs, the retry window and the settle step; the
// React state it feeds stays in den-home behind `onSettle`. No React, no network: SegmentHistory (below), the
// history half when a manifest rides the page, gets its fetch, storage and idle scheduler from den-home.

import { settleWithStored } from "@/lib/home-recovery";
import type { HistoryPayload } from "@/lib/history-days";
import {
  mergeSegments,
  planSegmentFetch,
  SEGMENT_CATALOG,
  type HistoryManifest,
  type HistorySegment,
} from "@/lib/history-segments";
import {
  readStoredSegments,
  segmentBodyOk,
  segmentVersion,
  slotFor,
  writeStored,
  type SearchKV,
  type StoredSegmentText,
} from "@/lib/search-cache";
import { HISTORY_SEGMENT_SHAPE } from "@/lib/search-shape";
import { clearIfSignedOut } from "@/lib/user-storage";

type Payload = { tracks: unknown[] };

/** How long a refresh waits on an unanswered history request before it goes on without it (finding 71783-F6,
 *  lane 71788): the request has no timeout, and a hung one held every refresh behind it. */
export const HELD_WAIT_MS = 5_000;
/** `p`'s answer, or null when it has not answered within `ms`. */
function answerWithin<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let t: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((done) => (t = setTimeout(() => done(null), ms)));
  return Promise.race([p, late]).finally(() => clearTimeout(t));
}

export type PairSettle<L extends Payload, H extends Payload> = ReturnType<
  typeof settleWithStored<L, H>
>;

export type SearchPairDeps<L extends Payload, H extends Payload> = {
  fetchLib: () => Promise<L | null>;
  fetchHist: () => Promise<H | null>;
  /** What the browser's copy held at mount (search-cache.ts), read when the pair settles. */
  stored: () => { lib: L | null; hist: H | null };
  /** The read that fills `stored().lib` (null: not started). Each settle waits for it before reading `stored()`, so
   *  a history that lands before the mount's read of the browser's copy is done (every segment stored: it lands with
   *  the history's own stored read) still settles with the stored library. Only the library's read: waiting for the
   *  whole read let den-home build a set from the stored halves first, a second build before history-ready
   *  (lane 72727). */
  storedLibRead?: () => Promise<unknown> | null;
  /** Called just before the requests start; `libStarting` when the library half is refetched. */
  onStart?: (libStarting: boolean) => void;
  /** The pair settled and was not superseded: `h` is the history half as it arrived, with any
   *  patch a refresh made while the pair was in flight. `pair` on the settle of both halves, not the
   *  history-first one (den-home stores that set for the next visit, lane 71793 C4). */
  onSettle: (s: PairSettle<L, H>, h: H | null, pair?: true) => void;
  retryMs: number;
  now?: () => number;
  /** held() and patchHistory()'s wait on an unanswered history request; HELD_WAIT_MS when unset. */
  heldWaitMs?: number;
};

export class SearchPair<L extends Payload, H extends Payload> {
  lib: Promise<L | null> | null = null;
  hist: Promise<H | null> | null = null;
  // When a failed half may be retried (see den-home's note on retryAt).
  private retryAt = 0;
  // Which history request the current `hist` descends from: bumped when the half is dropped or
  // fetched again, NOT when a refresh patches it. The pair's handler compared the ref itself, so
  // a patch landing while the pair was in flight read as "superseded" and the settle step never
  // ran (audit F3, lane 7643).
  private histGen = 0;
  // The latest patch of that request, so the settle builds from it and does not undo it.
  private histPatched: H | null = null;
  // A history refetch the retry window held: the held payload stays until the first load after it (70900-1).
  private histRefetchHeld = false;
  // The visit's last good history payload (a network body, or one a refresh patched). A refetch that fails settles
  // on it rather than on the copy stored at mount, and held() and patchHistory() read it while the history request
  // is dropped (finding 71783-F3, lane 71788).
  private lastHist: H | null = null;

  constructor(private readonly d: SearchPairDeps<L, H>) {}

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  /** den-home's loadIndex: idempotent; starts whichever half has no request. */
  load(): void {
    if ((!this.lib || !this.hist) && this.now() < this.retryAt) return;
    if (this.histRefetchHeld) {
      this.histRefetchHeld = false;
      this.hist = null;
    }
    if (this.lib && this.hist) return;
    this.d.onStart?.(!this.lib);
    this.lib ??= this.d.fetchLib();
    const histStarting = !this.hist;
    if (!this.hist) {
      this.hist = this.d.fetchHist();
      this.histGen++;
      this.histPatched = null;
    }
    const [lib, hist, gen] = [this.lib, this.hist, this.histGen];
    // The history half settles on its own when it lands first (multi-user PLAN §9.2, lane 71486): the day list
    // needs only the history, so history-ready no longer waits for the library. The library half is still in
    // flight, so it is answered by the browser's copy, neither dropped nor retried; the pair settles again on
    // both below. A failed history half waits for that settle, which drops it and arms the retry.
    let libLanded = false;
    void lib.then(() => (libLanded = true));
    // Each settle reads stored() only once the stored library is read (lane 72727): at once when it is, as usual by
    // then (that read has no idle wait), so the settle keeps its place ahead of den-home's build from the stored
    // halves, which it makes unnecessary.
    const read = this.d.storedLibRead?.()?.catch(() => undefined);
    let readDone = !read;
    void read?.then(() => (readDone = true));
    const whenRead = (f: () => void) => (readDone ? f() : void read!.then(f));
    if (histStarting) {
      void hist.then((fetched) =>
        whenRead(() => {
          if (libLanded || !fetched || this.lib !== lib || this.histGen !== gen) return;
          const h = this.histPatched ?? fetched;
          const stored = this.d.stored();
          const s = settleWithStored(stored.lib, h, stored.lib, stored.hist);
          this.lastHist = h;
          this.d.onSettle({ ...s, clearLib: false, armRetry: false }, h);
        }),
      );
    }
    void Promise.all([lib, hist]).then(([l, fetched]) =>
      whenRead(() => {
        // A refresh that found new plays drops the history request to force a re-fetch; ignore a
        // pair that was superseded while in flight. A refresh that PATCHED it supersedes nothing:
        // the pair settles on the patched payload.
        if (this.lib !== lib || this.histGen !== gen) return;
        const h = fetched && (this.histPatched ?? fetched);
        const stored = this.d.stored();
        // For the history half, the visit's last good payload comes before the copy stored at mount: a failed
        // refetch keeps the plays search knew (finding 71783-F3).
        const s = settleWithStored(l, h, stored.lib, this.lastHist ?? stored.hist);
        if (h) this.lastHist = h;
        if (s.clearLib) this.lib = null;
        if (s.clearHist) this.hist = null;
        if (s.armRetry) this.retryAt = this.now() + this.d.retryMs;
        this.d.onSettle(s, h, true);
      }),
    );
  }

  /** The history payload in memory, once its request answers; after a failed or dropped request, the visit's last
   *  good payload (null: none ever landed). A half that failed is asked for again first once its retry window has
   *  passed, so a refresh restarts it with no keystroke; before any half failed nothing starts early (71783-F3). */
  async held(): Promise<H | null> {
    if (this.retryAt) this.load();
    const wait = this.d.heldWaitMs ?? HELD_WAIT_MS;
    for (;;) {
      const p = this.hist;
      // A request still unanswered after the wait answers with the visit's last good payload (71783-F6).
      const v = p ? await answerWithin(p, wait) : null;
      if (this.hist === p) return v ?? this.lastHist;
    }
  }

  /** A refresh's delta could not cover the plays since the held payload (refreshHistoryAction's
   *  `historyBehind`, finding 8026-4): drop the history half and fetch it again, as patchHistory
   *  does when no payload is in memory. The pair settles on the new body. While a retry window
   *  holds the refetch (the library half failed), the held payload stays and search and patches
   *  keep using it; the first load() after the window drops it and fetches it again (70900-1). */
  refetchHistory(): void {
    if (this.hist && this.now() < this.retryAt) {
      this.histRefetchHeld = true;
      return;
    }
    this.hist = null;
    this.histGen++;
    this.load();
  }

  /** doRefresh's patch: `patch` returns the patched payload, or null when nothing changed.
   *  "refetch": no payload in memory, so the history half is dropped and fetched again, by the
   *  first load() after the retry window when one is armed. A payload refetchHistory held during
   *  the window is in memory, so it is patched. Once the window has ended, that held refetch starts
   *  first and the fresh body is patched: den-home's load() runs only at mount, on a query and on
   *  search focus, so nothing else would start it (71631-1).
   *  Otherwise the patched payload and the library half to build the set from. */
  async patchHistory(
    patch: (h: H) => H | null,
  ): Promise<"refetch" | null | { lib: L | null; hist: H }> {
    if (this.histRefetchHeld && this.now() >= this.retryAt) this.load();
    // Patch what `hist` holds once the wait ends, not the body of the request awaited: two
    // refreshes whose answers land while one request is in flight both wait on it, and the second
    // must build on the first's patch, or its plays are dropped for the visit (7742-1, lane 7950).
    let hist: H | null;
    // The wait is bounded only when the visit holds a last good payload to patch instead (71783-F6). With none,
    // held() answered null after its wait, the refresh asked for no delta, and no patch follows; a patch that does
    // wait here awaits the request itself, so it lands before the pair's settle, which builds on it (7742-1).
    const wait = this.lastHist ? (this.d.heldWaitMs ?? HELD_WAIT_MS) : null;
    for (;;) {
      const p = this.hist;
      // An unanswered request past the wait reads as none: the last good payload takes the patch (71783-F6).
      hist = p ? await (wait === null ? p : answerWithin(p, wait)) : null;
      if (this.hist === p) break;
    }
    if (!hist && this.lastHist) {
      // The request failed or was dropped, but the visit holds a good payload: the delta is patched into it, and
      // the dropped request stays dropped, so load() still asks for the half again (finding 71783-F3).
      const patched = patch(this.lastHist);
      if (!patched) return null;
      this.lastHist = patched;
      const lib = (this.lib ? await this.lib : null) ?? this.d.stored().lib;
      return { lib, hist: patched };
    }
    if (!hist) {
      this.hist = null;
      this.histGen++;
      this.load();
      return "refetch";
    }
    const patched = patch(hist);
    if (!patched) return null;
    this.hist = Promise.resolve(patched);
    this.histPatched = patched;
    this.lastHist = patched;
    // A failed library half answers from the browser's copy, as in the settle: the settle clears
    // the failed half's ref for its retry, and a patch after it built the set without every
    // never-played library song until the retry landed (F3b, lane 7657).
    const lib = (this.lib ? await this.lib : null) ?? this.d.stored().lib;
    return { lib, hist: patched };
  }
}

// ---- The history half as monthly segments (multi-user PLAN §9.1-9.2, P3; lane 71486) ---------------------------

/** What SegmentHistory reads of a response (the browser's Response). */
export type SegmentResponse = {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
};

export type SegmentHistoryDeps = {
  uid: string;
  /** The manifest Home's server render read beside the Home payload. */
  manifest: HistoryManifest;
  kv: SearchKV;
  fetch: (url: string) => Promise<SegmentResponse>;
  /** Runs a callback when the main thread is idle (requestIdleCallback; a timer where there is none). */
  idle: (cb: () => void) => void;
};

/** Home's history half when a manifest rides the page: `fetch()` is the pair's `fetchHist`, `read()` the browser's
 *  copy for search.
 *
 *  The browser's segment records are listed once, at construction (Home's mount). `fetch()` keeps every segment
 *  whose stored record planSegmentFetch keeps, or whose body this visit already holds at the manifest's version or
 *  newer, and requests the rest at once, before any idle callback: no If-None-Match, the version in the URL does that
 *  job. Parsing, the checks of segmentBodyOk and the merge wait for an idle callback. The answer is the merge only
 *  when every segment the manifest lists is held, so it is the complete history as of the manifest, fit for the day
 *  list (stored records it kept match the manifest the page was rendered with, so they are as fresh as a fetched
 *  body); otherwise null, a failed half, and the next `fetch()` asks for the missing segments alone (Codex review
 *  item 11). A body is replaced only by one of the same epoch at a version as new or newer, so a request that
 *  started first and lands last never replaces a newer body (item 12).
 *
 *  `read()` is the stored copy for search only, as the single body's was (STORE_MIGRATION §10): every stored record
 *  of the manifest's epoch, whatever its version, merged when they are the complete history as of some earlier time
 *  (only months newer than every stored month missing); a gap below would read as "never played", so then null. */
export class SegmentHistory {
  private manifest: HistoryManifest;
  private readonly stored: Promise<StoredSegmentText[]>;
  private storedBodies: Map<string, HistorySegment> | null = null;
  /** The one idle-callback parse of the stored records, once asked for (parsedStored). */
  private storedParse: Promise<Map<string, HistorySegment>> | null = null;
  /** Stored records whose text failed the checks: fetched instead. */
  private readonly storedBad = new Set<string>();
  private readonly held = new Map<string, HistorySegment>();

  constructor(private readonly d: SegmentHistoryDeps) {
    this.manifest = d.manifest;
    this.stored = readStoredSegments(d.kv, d.uid, d.manifest);
  }

  /** A newer manifest (the refresh's). True when it differs, so the history half must be loaded again. */
  setManifest(m: HistoryManifest): boolean {
    if (m.epoch === this.manifest.epoch && JSON.stringify(m.segments) === JSON.stringify(this.manifest.segments)) {
      return false;
    }
    this.manifest = m;
    return true;
  }

  async read(): Promise<HistoryPayload | null> {
    const recs = await this.stored;
    if (!recs.length) return null;
    const bodies = await this.parsedStored(recs);
    const months = [...bodies.keys()].filter((s) => s !== SEGMENT_CATALOG).sort();
    const newest = months.at(-1);
    for (const [seg] of this.d.manifest.segments) {
      if (bodies.has(seg)) continue;
      if (seg === SEGMENT_CATALOG || newest === undefined || seg < newest) return null;
    }
    return bodies.size ? mergeSegments([...bodies.values()]) : null;
  }

  async fetch(): Promise<HistoryPayload | null> {
    const m = this.manifest;
    const recs = await this.stored;
    const usable = recs.filter((r) => !this.held.has(r.seg) && !this.storedBad.has(r.seg));
    const plan = new Set(planSegmentFetch(m, usable.map((r) => ({ seg: r.seg, v: r.v, n: r.n, shape: HISTORY_SEGMENT_SHAPE }))));
    const want: [string, number][] = [];
    const fromStore: StoredSegmentText[] = [];
    for (const [seg, v, n] of m.segments) {
      const h = this.held.get(seg);
      if (h) {
        const hv = segmentVersion(h.v, m.epoch);
        if (hv !== null && (hv > v || (hv === v && h.n === n))) continue;
      } else if (!plan.has(seg)) {
        fromStore.push(usable.find((r) => r.seg === seg)!);
        continue;
      }
      want.push([seg, v]);
    }
    // Issued here, at the call (Home's mount), before any idle callback.
    const texts = await Promise.all(want.map(([seg, v]) => this.request(m.epoch, seg, v)));
    // Bodies this call fetched are parsed in an idle callback of its own. With none fetched, it waits only for the
    // stored records' one parse, which read() shares (parsedStored), not for a second idle callback: on a repeat open
    // in the lab that second callback came ~1 s after the first, with the history half complete and waiting on it
    // (lane 72717).
    if (want.length) await this.idle();
    let complete = true;
    want.forEach(([seg, v], i) => {
      const text = texts[i];
      const b = text === null ? null : this.parse(text, seg, m.epoch, v);
      if (b) this.keep(b, text, m.epoch);
      else complete = false;
    });
    if (fromStore.length) {
      const bodies = want.length ? this.parseStored(recs) : await this.parsedStored(recs);
      for (const r of fromStore) {
        const b = bodies.get(r.seg);
        if (b && b.v === r.v) this.keep(b, null, m.epoch);
        else {
          this.storedBad.add(r.seg);
          complete = false;
        }
      }
    }
    const all = m.segments.map(([seg]) => this.held.get(seg));
    if (!complete || all.some((b) => !b)) return null;
    return mergeSegments(all as HistorySegment[]);
  }

  private idle(): Promise<void> {
    return new Promise<void>((done) => this.d.idle(done));
  }

  private async request(epoch: string, seg: string, v: number): Promise<string | null> {
    try {
      const r = await this.d.fetch(
        `/api/search/h/${encodeURIComponent(seg)}?v=${encodeURIComponent(`${epoch}.${v}`)}&s=${HISTORY_SEGMENT_SHAPE}`,
      );
      clearIfSignedOut(r, this.d.uid);
      return r.ok ? await r.text() : null;
    } catch {
      return null;
    }
  }

  private parse(text: string, seg: string, epoch: string, minVersion: number): HistorySegment | null {
    try {
      const d: unknown = JSON.parse(text);
      return segmentBodyOk(d, this.d.uid, seg, epoch, minVersion) ? (d as HistorySegment) : null;
    } catch {
      return null;
    }
  }

  /** parseStored's answer, parsed inside an idle callback, once: read() and a fetch() with nothing to fetch wait on
   *  the same one. */
  private parsedStored(recs: StoredSegmentText[]): Promise<Map<string, HistorySegment>> {
    if (this.storedBodies) return Promise.resolve(this.storedBodies);
    return (this.storedParse ??= this.idle().then(() => this.parseStored(recs)));
  }

  /** The stored records' bodies that pass the checks, parsed once. */
  private parseStored(recs: StoredSegmentText[]): Map<string, HistorySegment> {
    if (!this.storedBodies) {
      this.storedBodies = new Map();
      for (const r of recs) {
        const b = this.parse(r.text, r.seg, this.d.manifest.epoch, 0);
        if (b && b.v === r.v) this.storedBodies.set(r.seg, b);
      }
    }
    return this.storedBodies;
  }

  private keep(b: HistorySegment, text: string | null, epoch: string): void {
    const cur = this.held.get(b.seg);
    const cv = cur ? segmentVersion(cur.v, epoch) : null;
    if (cv !== null && cv > segmentVersion(b.v, epoch)!) return;
    this.held.set(b.seg, b);
    if (text !== null) {
      void writeStored(this.d.kv, slotFor(this.d.uid, "history", b.seg, epoch), b.v, text, null, b.n);
    }
  }
}
