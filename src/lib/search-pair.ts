// Home's history half as monthly segments (multi-user PLAN §9.1-9.2, P3; lane 71486). No React, no network:
// SegmentHistory, the history half when a manifest rides the page, gets its fetch, storage and idle scheduler from
// den-home. [Lane 71601's port onto mu/deploy-p4a: main's search-pair.ts also holds SearchPair, its den-home's
// request pair (lane 7643). This line keeps that pair inline in den-home.tsx, so only SegmentHistory is here.]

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
    await this.idle();
    const bodies = this.parseStored(recs);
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
    await this.idle();
    let complete = true;
    want.forEach(([seg, v], i) => {
      const text = texts[i];
      const b = text === null ? null : this.parse(text, seg, m.epoch, v);
      if (b) this.keep(b, text, m.epoch);
      else complete = false;
    });
    if (fromStore.length) {
      const bodies = this.parseStored(recs);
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
      void writeStored(this.d.kv, slotFor(this.d.uid, "history", b.seg, epoch), b.v, text, b.n);
    }
  }
}
