// The open tab's sync cadence, as /api/sync last said it (docs/multi-user/CAPACITY.md §6):
// 2 minutes normally, 5 in economy and freeze. SyncOnLoad's loop (below) is the one caller of
// /api/sync and records each reply's interval here; Home's open-tab refresh (den-home.tsx) reads
// it for its own timer, focus throttle and song-change refreshes (trackChangeRefresh). Browser module: one tab, one value. Framework-free
// so the timing is known-answer tested with fake timers (tests/budget-modes.test.ts).
import { SYNC_INTERVAL_MS } from "@/lib/budget/modes";

export const DEFAULT_SYNC_INTERVAL_MS = SYNC_INTERVAL_MS.normal;
let current = DEFAULT_SYNC_INTERVAL_MS;
let libraryKickHeld = false;

/** The tab timer's next post while the cron's ticks run (lane 71734 R6): /api/sync's timer then
 *  answers `reason: "cron"` and does nothing, so asking every 2 minutes was 90 empty posts per
 *  visible 3 hours. The reply names it as `timerMs`; once no tick has run in 5 minutes the timer
 *  runs the step and the reply goes back to the interval. Only the timer's own delay: Home's
 *  refresh and the return-to-tab gap still follow `intervalMs`. */
export const TAB_TIMER_WHILE_CRON_MS = 10 * 60_000;

/** The delay the reply asks of the timer's next post, if it names one. */
function timerMsOf(body: unknown): number | null {
  const v = (body as { timerMs?: unknown } | null)?.timerMs;
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
}

export function syncIntervalMs(): number {
  return current;
}

/** Take the interval from a /api/sync reply; anything else (an error, an older deployment's
 *  reply) keeps the last one. A reply with an interval that no longer says "freeze" also
 *  releases the library kick's hold (below). */
export function noteSyncReply(body: unknown): void {
  const v = (body as { intervalMs?: unknown } | null)?.intervalMs;
  if (typeof v === "number" && Number.isFinite(v) && v > 0) {
    current = v;
    if ((body as { skipped?: unknown }).skipped !== "freeze") libraryKickHeld = false;
  }
}

/** The library kick (components/playlists-sync.tsx) holds after /api/playlists/sync answers
 *  "frozen", until a /api/sync reply says the freeze is over (finding 70155-2). */
export function holdLibraryKick(): void {
  libraryKickHeld = true;
}

export function libraryKickHolds(): boolean {
  return libraryKickHeld;
}

/** How long an ambient trigger (a return to the tab, a timer) waits after the last run: the
 *  caller's own gap normally; under a longer server interval, that interval less 30 s, so a
 *  timer firing on the interval is never the one skipped. */
export function ambientGapMs(normalGapMs: number): number {
  return current > DEFAULT_SYNC_INTERVAL_MS ? current - 30_000 : normalGapMs;
}

/** A song change's history refresh on Home (den-home.tsx): one, at once. The 4 s echo for
 *  Spotify's recently-played lag went with lane 71734 R6: the action harvests nothing and the
 *  tick stores the play up to 2 minutes later, so the echo could not see it either. Under a
 *  longer server interval (economy, freeze) it waits until that interval has passed since the
 *  last refresh (`lastAt`, which `run` stamps), so song changes cost no more than the open-tab
 *  refresh; one that comes due on a hidden tab is dropped, and the return to the tab catches
 *  up. Returns the cancel. */
export function trackChangeRefresh(
  run: () => void,
  lastAt: () => number,
  visible: () => boolean,
): () => void {
  let t: ReturnType<typeof setTimeout> | undefined;
  const at = (deferred: boolean) => {
    const wait = current > DEFAULT_SYNC_INTERVAL_MS ? lastAt() + current - Date.now() : 0;
    if (wait > 0) {
      t = setTimeout(() => at(true), wait);
      return;
    }
    if (deferred && !visible()) return;
    run();
  };
  at(false);
  return () => clearTimeout(t);
}
// Who hears that a sync came back (any reply, a failure included): Home, while its strip is empty,
// re-reads the store then, so a new user's first plays reach the list as soon as the load's step
// has stored them instead of at the next 2-minute refresh (lane 71740 A2).
const replyListeners = new Set<() => void>();
export function onSyncReply(fn: () => void): () => void {
  replyListeners.add(fn);
  return () => void replyListeners.delete(fn);
}

/** Which trigger a sync is, as /api/sync's `x-sync` header names it (multi-user PLAN §7.6): the
 *  load and a return to the tab (`load`) run the open app's step at once; the timer (`timer`)
 *  only when no cron tick has run in 5 minutes. */
export type SyncKind = "load" | "timer";

/** SyncOnLoad's loop: sync on start, then one interval after each sync (or the reply's
 *  `timerMs`, 10 minutes while the cron's ticks run), and on a return to the tab once the
 *  ambient gap has passed. A hidden tab never syncs. */
export class SyncLoop {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastAt = Number.NEGATIVE_INFINITY;
  private stopped = true;

  constructor(
    private readonly post: (kind: SyncKind) => Promise<unknown>,
    private readonly visible: () => boolean,
  ) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    void this.run("load");
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  focus(): void {
    if (!this.stopped && Date.now() - this.lastAt >= ambientGapMs(0)) void this.run("load");
  }

  private async run(kind: SyncKind): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    let delay: number | null = null;
    if (this.visible()) {
      this.lastAt = Date.now();
      const reply = await this.post(kind).catch(() => null);
      noteSyncReply(reply);
      delay = timerMsOf(reply);
      for (const fn of replyListeners) {
        try {
          fn();
        } catch {
          /* a listener's failure never stops the loop */
        }
      }
    }
    if (this.stopped) return;
    // Two runs can overlap (a return to the tab while a sync is out): one timer, the later.
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.run("timer"), delay ?? current);
  }
}
