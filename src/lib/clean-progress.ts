// Shared glue for surfacing a clean's background reconcile across the app. The job
// itself lives in the server task registry; here we just remember which tasks are
// active (in localStorage, so they survive reloads) for CleanProgressWatcher to poll.
// The key is the user's (userStorageName(uid, "clean:active")): another user signing in on
// this browser neither sees nor polls this one's clean (multi-user PLAN §6.2 layer 6).
//
// A LIST: the server's lock is per playlist, so a clean of another playlist can start while the
// first still tidies. One stored task let the second overwrite the first, whose "Tidied …" or
// "Couldn't finish tidying …" toast then never showed (lane 71787, finding 6).
import type { Point } from "@/lib/dock-motion";
import { userStorageName } from "@/lib/user-storage";

export const cleanActiveKey = (uid: string) => userStorageName(uid, "clean:active");

export type CleanActive = { taskId: string; playlistId: string };

/** Every clean still being watched, oldest first. An older build's single stored object reads
 *  as a list of one. */
export function readCleanActives(uid: string): CleanActive[] {
  try {
    const raw = localStorage.getItem(userStorageName(uid, "clean:active"));
    if (!raw) return [];
    const v = JSON.parse(raw) as CleanActive | CleanActive[] | null;
    return (Array.isArray(v) ? v : [v]).filter((a): a is CleanActive => !!a && typeof a.taskId === "string");
  } catch {
    return [];
  }
}

export function writeCleanActive(uid: string, active: CleanActive, from?: Point | null): void {
  const list = readCleanActives(uid).filter((a) => a.taskId !== active.taskId);
  localStorage.setItem(userStorageName(uid, "clean:active"), JSON.stringify([...list, active]));
  // Nudge the watcher to start polling immediately (same-tab; cross-tab uses the
  // native `storage` event). `from` is the dock pill the clean was started from: the
  // watcher's pill grows out of it (den.css, "The dock's motion").
  window.dispatchEvent(new CustomEvent<Point | null>("clean:active", { detail: from ?? null }));
}

/** Stop watching one clean; the key goes when none is left. */
export function clearCleanActive(uid: string, taskId: string): void {
  const list = readCleanActives(uid).filter((a) => a.taskId !== taskId);
  if (list.length) localStorage.setItem(userStorageName(uid, "clean:active"), JSON.stringify(list));
  else localStorage.removeItem(userStorageName(uid, "clean:active"));
}
