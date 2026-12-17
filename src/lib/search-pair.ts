// Home's two search payload requests and the refresh that patches the history half, extracted
// from den-home's loadIndex/doRefresh so the race between them is a known-answer test (lane
// 7643, audit finding F3). Holds the request refs, the retry window and the settle step; the
// React state it feeds stays in den-home behind `onSettle`. No React, no network.

import { settleWithStored } from "@/lib/home-recovery";

type Payload = { tracks: unknown[] };

export type PairSettle<L extends Payload, H extends Payload> = ReturnType<
  typeof settleWithStored<L, H>
>;

export type SearchPairDeps<L extends Payload, H extends Payload> = {
  fetchLib: () => Promise<L | null>;
  fetchHist: () => Promise<H | null>;
  /** What the browser's copy held at mount (search-cache.ts), read when the pair settles. */
  stored: () => { lib: L | null; hist: H | null };
  /** Called just before the requests start; `libStarting` when the library half is refetched. */
  onStart?: (libStarting: boolean) => void;
  /** The pair settled and was not superseded: `h` is the history half as it arrived, with any
   *  patch a refresh made while the pair was in flight. */
  onSettle: (s: PairSettle<L, H>, h: H | null) => void;
  retryMs: number;
  now?: () => number;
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

  constructor(private readonly d: SearchPairDeps<L, H>) {}

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  /** den-home's loadIndex: idempotent; starts whichever half has no request. */
  load(): void {
    if ((!this.lib || !this.hist) && this.now() < this.retryAt) return;
    if (this.lib && this.hist) return;
    this.d.onStart?.(!this.lib);
    this.lib ??= this.d.fetchLib();
    if (!this.hist) {
      this.hist = this.d.fetchHist();
      this.histGen++;
      this.histPatched = null;
    }
    const [lib, hist, gen] = [this.lib, this.hist, this.histGen];
    void Promise.all([lib, hist]).then(([l, fetched]) => {
      // A refresh that found new plays drops the history request to force a re-fetch; ignore a
      // pair that was superseded while in flight. A refresh that PATCHED it supersedes nothing:
      // the pair settles on the patched payload.
      if (this.lib !== lib || this.histGen !== gen) return;
      const h = fetched && (this.histPatched ?? fetched);
      const stored = this.d.stored();
      const s = settleWithStored(l, h, stored.lib, stored.hist);
      if (s.clearLib) this.lib = null;
      if (s.clearHist) this.hist = null;
      if (s.armRetry) this.retryAt = this.now() + this.d.retryMs;
      this.d.onSettle(s, h);
    });
  }

  /** The history payload in memory, once its request answers (null: none, or it failed). */
  async held(): Promise<H | null> {
    for (;;) {
      const p = this.hist;
      const v = p ? await p : null;
      if (this.hist === p) return v;
    }
  }

  /** A refresh's delta could not cover the plays since the held payload (refreshHistoryAction's
   *  `historyBehind`, finding 8026-4): drop the history half and fetch it again, as patchHistory
   *  does when no payload is in memory. The pair settles on the new body. */
  refetchHistory(): void {
    this.hist = null;
    this.histGen++;
    this.load();
  }

  /** doRefresh's patch: `patch` returns the patched payload, or null when nothing changed.
   *  "refetch": no payload in memory, so the history half is dropped and fetched again.
   *  Otherwise the patched payload and the library half to build the set from. */
  async patchHistory(
    patch: (h: H) => H | null,
  ): Promise<"refetch" | null | { lib: L | null; hist: H }> {
    // Patch what `hist` holds once the wait ends, not the body of the request awaited: two
    // refreshes whose answers land while one request is in flight both wait on it, and the second
    // must build on the first's patch, or its plays are dropped for the visit (7742-1, lane 7950).
    let hist: H | null;
    for (;;) {
      const p = this.hist;
      hist = p ? await p : null;
      if (this.hist === p) break;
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
    // A failed library half answers from the browser's copy, as in the settle: the settle clears
    // the failed half's ref for its retry, and a patch after it built the set without every
    // never-played library song until the retry landed (F3b, lane 7657).
    const lib = (this.lib ? await this.lib : null) ?? this.d.stored().lib;
    return { lib, hist: patched };
  }
}
