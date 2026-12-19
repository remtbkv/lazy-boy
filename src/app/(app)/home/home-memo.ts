// Home's last network-built search set and history, kept in module scope for the tab's life (lane 71793, lane
// 71782's C2). A return to Home from another tab remounts DenHome; without this the remount read IndexedDB, waited
// for an idle callback, parsed and merged the stored segments and built the set again before search answered or the
// day list could group out of memory. No React, no browser API.
//
// Per uid: a mount for any other uid starts empty, as a body naming another user is dropped (multi-user PLAN §6.2
// layer 6). The set alone may be older than the page, as the browser's stored copy may be (search only, replaced
// when the network pair lands). The history also feeds the day list, which is never staler than the page's
// manifest, so it is handed back only to a mount whose manifest is the one it was loaded under.
import type { HistoryPayload } from "@/lib/history-days";
import type { HistoryManifest } from "@/lib/history-segments";

/** A manifest as a comparable key; "" for none, which never matches. */
export function manifestKey(m: HistoryManifest | null | undefined): string {
  return m ? JSON.stringify([m.epoch, m.segments]) : "";
}

export type HomeMemo<E> = {
  uid: string;
  /** manifestKey of the manifest `history` was loaded under; "" when that is not known. */
  manifest: string;
  entries: E[];
  playsKnown: boolean;
  history: HistoryPayload | null;
};

let memo: HomeMemo<unknown> | null = null;

/** What a mount of Home for `uid`, rendered with `manifest`, may start with; null when nothing is kept for `uid`. */
export function readHomeMemo<E>(
  uid: string,
  manifest: HistoryManifest | null | undefined,
): { entries: E[]; playsKnown: boolean; history: HistoryPayload | null } | null {
  if (!memo || memo.uid !== uid) return null;
  const key = manifestKey(manifest);
  return {
    entries: memo.entries as E[],
    playsKnown: memo.playsKnown,
    history: key !== "" && memo.manifest === key ? memo.history : null,
  };
}

export function writeHomeMemo<E>(m: HomeMemo<E>): void {
  memo = m;
}
