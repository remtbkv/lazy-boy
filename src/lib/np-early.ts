// The first /api/now-playing request of a document load, sent from an inline script in the (app) layout's HTML
// (lane 72717), so it travels while the page's JavaScript downloads and hydrates instead of after. In Rem's own
// opens of Home, Dec 9-23, the player showed 3.3 s (p50) into the load, about a second after the rows, and the
// poll's round trip alone was 1.3-1.5 s. The provider's first poll (now-playing-context.tsx pollOnce) takes this
// answer in place of its own fetch, once.
//
// What it must not do:
// - show an old state: an answer is taken only while its request is under NP_EARLY_MAX_AGE_MS old, and its progress
//   is aged from when it arrived (agePlaying), as a relayed state's is;
// - replace a newer state: pollOnce stamps it with its request's send time, not with when it is taken, and applies
//   it only when that is after the state the tab holds, as applyShared does a relayed state; its broadcast carries
//   that stamp, so no other tab takes it over a newer one either (lane 72727);
// - show another user's player: the request rides the same cookie the layout was rendered for, and pollOnce's own
//   check of the body's `u` (namesAnotherUser) runs on it as on any answer;
// - be used twice, or by a poll that must get past the server's memo (`fresh`): takeEarlyNowPlaying hands it out
//   once, and a fresh poll takes it and drops it (lane 72727), so no later poll inside the age limit uses it.
// Only a document load runs the script: a client navigation that renders the layout inserts it without running it.
// Its cost: when no poll asks within the age limit (another tab leads), the request was one /api/now-playing call
// more than before. A leader holding a cached state under one poll period old polls at once while the early answer
// waits (earlyNowPlayingWaiting), so that case uses it.

import type { PolledPlaying } from "@/lib/now-playing-poll";

/** The window property the script fills. */
export const NP_EARLY_KEY = "__lbNpEarly";

/** How old the early request may be when a poll takes it: under one steady poll period (6 s). */
export const NP_EARLY_MAX_AGE_MS = 5_000;

export type EarlyAnswer = { res: Response; sentAt: number; gotAt: number };

type EarlySlot = { at: number; p: Promise<{ r: Response; got: number } | null> };

/** The inline script: no imports, no app code, a failure of any kind leaves the slot empty. */
export const NP_EARLY_SCRIPT =
  `try{window.${NP_EARLY_KEY}={at:Date.now(),p:fetch("/api/now-playing",{cache:"no-store"})` +
  `.then(function(r){return{r:r,got:Date.now()}},function(){return null})}}catch(e){}`;

/** Whether an early request is waiting to be taken and still young enough: the leader then polls at once instead of
 *  continuing a fresh state's schedule, so the request is used. */
export function earlyNowPlayingWaiting(now: number = Date.now()): boolean {
  try {
    const slot = (window as unknown as Record<string, EarlySlot | undefined>)[NP_EARLY_KEY];
    return !!slot && typeof slot.at === "number" && !!slot.p && now >= slot.at && now - slot.at <= NP_EARLY_MAX_AGE_MS;
  } catch {
    return false;
  }
}

/** The early answer, at most once per document: null when there is none, it was taken, or its request is older
 *  than NP_EARLY_MAX_AGE_MS. Resolves null when the request failed on the network, so the caller fetches itself. */
export function takeEarlyNowPlaying(now: number = Date.now()): Promise<EarlyAnswer | null> | null {
  let slot: EarlySlot | undefined;
  try {
    const w = window as unknown as Record<string, EarlySlot | undefined>;
    slot = w[NP_EARLY_KEY];
    if (!slot) return null;
    w[NP_EARLY_KEY] = undefined;
  } catch {
    return null;
  }
  if (typeof slot.at !== "number" || !slot.p || now - slot.at > NP_EARLY_MAX_AGE_MS || now < slot.at) return null;
  const sentAt = slot.at;
  return slot.p.then(
    (v) => (v && v.r ? { res: v.r, sentAt, gotAt: v.got } : null),
    () => null,
  );
}

/** An early answer's state as of its request's send time, the time pollOnce stamps it with: its progress, as of its
 *  arrival, moved back by the round trip, so a tab that ages it from that stamp (applyShared) shows what the taking
 *  tab shows. */
export function earlyAsSent<P extends PolledPlaying>(p: P, sentAt: number, gotAt: number): P {
  if (!p || !p.isPlaying || gotAt <= sentAt) return p;
  return { ...p, progressMs: Math.max(0, p.progressMs - (gotAt - sentAt)) };
}
