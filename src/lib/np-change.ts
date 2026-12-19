// The np-change beacon (docs/NOW_PLAYING_2S.md §4.1, lane L1): for every song change a visible
// tab renders, an upper bound on change → render, so today's latency (skips above all) is a
// measurement instead of a model. Pure; now-playing-context.tsx files it, scripts/np-latency.mjs
// reads it.
//
// Clocks: the change happened p_new ms before Spotify sampled (the new song's own progress, a
// duration on Spotify's side), and the sample lies inside the request, so
//   latency ≤ p_new + (reply received − request sent) + (render − received),
// every term on the browser's clock. Premise: the new song played without a pause or seek from
// the change to the sample. A pause (resumed by the sample) or a seek back on it leaves p_new
// short by the pause or seek, so the value reads below the latency and the row is still filed
// natural/skip/in-app (B current at 1,033,000, paused 10 s, sampled at 1,057,400: value 14,632
// against 24,400, kind natural; finding 70923-3). One answer cannot tell this apart, and the
// rows are left as they are (a still-paused answer is kind=paused, below). Nothing subtracts a stamp from another machine's clock;
// `ts_delta` (the change estimate minus Spotify's playback-state `timestamp`) is a cross-check.

type Answer = { track: { id: string }; isPlaying: boolean; progressMs: number; durationMs: number; timestamp?: number };

export type NpChangeKind = "natural" | "skip" | "in-app" | "start" | "return" | "paused";

export type NpChange = {
  /** The bound, ms. */
  value: number;
  kind: NpChangeKind;
  pNew: number;
  rtt: number;
  render: number;
  /** How long after the change estimate (receivedAt − p_new) the last answer still showing the
   *  old song landed: Spotify's lag, not ours. The estimate runs late by the new reply's leg, so
   *  this is a lower bound on that lag (0 = none seen beyond the reply's leg; finding 70923-2). */
  lagHint: number;
  tsDelta?: number;
};

/** A change ends this close to the old song's predicted end (or past it) → it ran out. */
const NATURAL_SLACK_MS = 2_000;
/** A change this soon after an in-app play is that play landing. */
const IN_APP_MS = 5_000;
/** The tab was hidden at some point after `since`: it went hidden then, or it came back into view
 *  then (a hidden tab keeps applying states: the hidden leader's boundary polls, a follower's
 *  relayed ones, so `since` can fall inside the spell; review 0158 finding 1). It did not watch the
 *  change happen (a tab coming back finds the change minutes late; requestAnimationFrame waits
 *  while hidden), so the bound measures the time away and the row is filed as kind=return,
 *  reported apart (review 0156 M5). */
const away = (hiddenAt: number | null | undefined, visibleAt: number | null | undefined, since: number) =>
  (hiddenAt != null && hiddenAt >= since) || (visibleAt != null && visibleAt > since);

export function npChange(i: {
  /** What the bar showed before this answer, and when that was received. */
  shown: Answer | null;
  shownAt: number;
  next: Answer;
  sentAt: number;
  receivedAt: number;
  renderedAt: number;
  /** When the last in-app play (double-click, menu Play, Resume) went out, or null. */
  inAppAt: number | null;
  /** When the tab last went hidden, or null. */
  hiddenAt?: number | null;
  /** When the tab last came into view, or null. */
  visibleAt?: number | null;
}): NpChange | null {
  const { shown, next } = i;
  if (shown && shown.track.id === next.track.id) return null;
  const pNew = Math.max(0, Math.round(next.progressMs));
  const rtt = Math.max(0, Math.round(i.receivedAt - i.sentAt));
  const render = Math.max(0, Math.round(i.renderedAt - i.receivedAt));
  const changeAt = i.receivedAt - pNew;
  let kind: NpChangeKind;
  if (away(i.hiddenAt, i.visibleAt, i.shownAt)) kind = "return";
  // A new song answered paused stopped counting progress, so p_new no longer reaches back to the
  // change and the value is no bound (finding 70146-8). NOW_PLAYING_2S §4.1: an estimate gone
  // wrong is excluded from the bound and counted, so it is filed apart as kind=paused.
  else if (next.isPlaying === false) kind = "paused";
  else if (!shown || !shown.isPlaying) kind = "start";
  // A click after the change estimate cannot be what caused it (finding 70923-1).
  else if (i.inAppAt !== null && i.inAppAt <= changeAt && i.receivedAt - i.inAppAt < IN_APP_MS) kind = "in-app";
  else {
    const leftAtChange = shown.durationMs - (shown.progressMs + (changeAt - i.shownAt));
    kind = shown.durationMs > 0 && leftAtChange <= NATURAL_SLACK_MS ? "natural" : "skip";
  }
  return {
    value: pNew + rtt + render,
    kind,
    pNew,
    rtt,
    render,
    lagHint: shown ? Math.max(0, Math.round(i.shownAt - changeAt)) : 0,
    ...(typeof next.timestamp === "number" ? { tsDelta: Math.round(changeAt - next.timestamp) } : {}),
  };
}

/** The in-app path's bound: click → render, the action's round trip included. `shownAt` is when
 *  the provider applied the song. */
export function npInApp(i: {
  startedAt: number;
  shownAt: number;
  renderedAt: number;
  hiddenAt?: number | null;
  visibleAt?: number | null;
}): NpChange {
  return {
    value: i.renderedAt - i.startedAt,
    kind: away(i.hiddenAt, i.visibleAt, i.startedAt) ? "return" : "in-app",
    pNew: 0,
    rtt: i.shownAt - i.startedAt,
    render: i.renderedAt - i.shownAt,
    lagHint: 0,
  };
}

/** The beacon's meta: `path` (poll | in-app; the watcher's stream later), the bound's terms and
 *  a per-tab sequence number, so a lost batch shows as a gap (REVIEW H4.3). */
export function npChangeMeta(c: NpChange, path: string, seq: number): string {
  return `path=${path}|kind=${c.kind}|p_new=${c.pNew}|rtt=${c.rtt}|render=${c.render}|lag=${c.lagHint}|ts_delta=${c.tsDelta ?? ""}|seq=${seq}`;
}

/** An in-app play (context-menu Play, Play from a playlist, dock Resume): run the action, and
 *  only when it succeeds show the song on the bar, stamped with when the action went out so the
 *  beacon can time click → render. A failure leaves the bar alone. */
export async function playThenShow<R extends { ok: boolean }>(
  action: () => Promise<R>,
  show: (startedAt: number, result: R) => void,
  now: () => number = Date.now,
): Promise<R> {
  const startedAt = now();
  const r = await action();
  if (r.ok) show(startedAt, r);
  return r;
}
