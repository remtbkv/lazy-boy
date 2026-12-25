// Browser storage per user (docs/multi-user/PLAN.md §6.2 layer 6, M7). Client-safe: no server
// imports.
//
// Every name that holds a user's data (localStorage, sessionStorage, IndexedDB, BroadcastChannel,
// Web Lock) is built by `userStorageName`, which puts the uid in it, so two users' tabs in one
// browser neither read nor relay each other's state (static check S6 in
// tests/isolation/static.test.ts lists the names still built by hand). Sign-out, and a 401 that
// carries the signed-out marker, clear every user's entries on this device; a 5xx, a 503
// "unavailable" or a network error clears nothing, so a store blip does not cost the next visit
// its cache.

import { discardMetrics } from "@/lib/metrics-client";

/** Names that hold a user's data. Device-level names (the build-skew reload stamp, the perf
 *  flag, the metrics session id, the error-reload stamp) are not user data and stay. */
export const USER_DATA_NAMES = [
  "lb-nowplaying", // now-playing cache (localStorage) and its BroadcastChannel
  "lb-nowplaying-leader", // the polling leader's Web Lock
  "lb-days", // Home's day list (sessionStorage)
  "clean:active", // a clean in progress (localStorage)
  "lb-ring:", // the account avatar ring color per profile picture URL; only chrome.tsx reads and writes it (sessionStorage)
  "lb-search", // Home's search payloads (an IndexedDB database, search-cache.ts)
] as const;

export type UserDataName = (typeof USER_DATA_NAMES)[number];

/** The per-user form of a storage, channel or lock name. */
export function userStorageName(uid: string, name: UserDataName): string {
  return `${name}@${uid}`;
}

type KeyedStorage = Pick<Storage, "length" | "key" | "removeItem">;

function isUserDataKey(key: string): boolean {
  return USER_DATA_NAMES.some((n) => key === n || key.startsWith(n.endsWith(":") ? n : `${n}@`));
}

/** Remove every user's data from the given stores (both the per-user names and the bare
 *  single-user names written before Phase 1). Returns the keys removed. */
export function clearUserStorage(stores: KeyedStorage[]): string[] {
  const removed: string[] = [];
  for (const s of stores) {
    const keys: string[] = [];
    for (let i = 0; i < s.length; i++) {
      const k = s.key(i);
      if (k !== null && isUserDataKey(k)) keys.push(k);
    }
    for (const k of keys) {
      s.removeItem(k);
      removed.push(k);
    }
  }
  return removed;
}

export const SIGNED_OUT_HEADER = "x-lb-signed-out";

/** Beside the signed-out marker when the session is gone because its Spotify grant died, so the tab
 *  goes to /reconnect, which explains it, rather than /login (lane 71786 F4). */
export const RECONNECT_HEADER = "x-lb-reconnect";

/** On a request from a page's own fetcher: the uid the page was rendered for (lib/tab-user.ts). */
export const PAGE_USER_HEADER = "x-lb-page-user";

export function pageUserHeader(uid: string): Record<string, string> {
  return { [PAGE_USER_HEADER]: uid };
}

// Whom this document was opened for: the first user its (app) layout named, until the document goes.
let tabOwner: string | null = null;

/** The first uid this document was given, whichever one it is given later. A soft navigation can leave
 *  the (app) layout and come back to it signed in as someone else, with the first user's pages still in
 *  Next's router cache: Back would show one of them under the new user's name, and its buttons would act
 *  as them (lane 72789). A server render keeps nothing. */
export function openTabFor(uid: string): string {
  if (typeof window === "undefined") return uid;
  return (tabOwner ??= uid);
}

/** Whom this document was opened for; null where no (app) layout has rendered in it. */
export function tabUser(): string | null {
  return tabOwner;
}

/** Name the tab's user on what Next's router fetches (a link, Back, router.refresh(), an action's reply),
 *  which takes no headers of ours, so that a page can tell it is rendered for a tab of someone else's
 *  (lib/tab-user.ts tabIsTheirs). Everything else goes out as it was. */
export function nameRouterFetches(w: { fetch: typeof fetch }, uid: string): void {
  const send = w.fetch;
  w.fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    if (!headers.has("rsc") && !headers.has("next-action")) return send.call(w, input, init);
    headers.set(PAGE_USER_HEADER, uid);
    return send.call(w, input, { ...init, headers });
  };
}

/** On the 409 that refuses it: the browser is signed in as someone else now. */
export const OTHER_USER_HEADER = "x-lb-other-user";

/** The one line a person sees when that happens, on the page as it reloads for the account now in use. */
export const OTHER_USER_LINE = "This browser is signed in to another account now, so the page was reloaded.";

/** True only for the app's own 401 that says the session is gone. */
export function isSignedOutResponse(res: { status: number; headers: { get(name: string): string | null } }): boolean {
  return res.status === 401 && res.headers.get(SIGNED_OUT_HEADER) === "1";
}

/** A payload from the network or from storage is used only if it names the page's user. */
export function bodyIsFor(body: unknown, uid: string): boolean {
  return typeof body === "object" && body !== null && (body as { u?: unknown }).u === uid;
}

/** A body that names a user, and not the page's: the browser's cookie now belongs to someone
 *  else (a sign-in in another tab), so this page's uid, and every storage name built from it,
 *  is stale. A signed-out body names no one and is not this. */
export function namesAnotherUser(body: unknown, uid: string): boolean {
  const u = typeof body === "object" && body !== null ? (body as { u?: unknown }).u : undefined;
  return typeof u === "string" && u !== uid;
}

type Databases = Pick<IDBFactory, "deleteDatabase"> & { databases?: () => Promise<{ name?: string }[]> };

/** Delete every user's IndexedDB database on this device: each name that is user data, per-user
 *  or the bare name written before Phase 1. The bare one and the page user's are deleted by name;
 *  other users' are found with indexedDB.databases(), which a browser without it (Firefox before
 *  126) cannot list, so there theirs stay until their own sign-out. A page with no user (/login,
 *  the pages after Log out and Disconnect) has no name of its own to add. The named ones go before
 *  the list is asked for, so a databases() that rejects or never settles loses only the others,
 *  as on a browser without it (finding 7895-1). A delete waits for open connections to close;
 *  nothing here waits for it. */
export async function clearUserDatabases(idb: Databases, pageUid?: string): Promise<string[]> {
  const known = ["lb-search", ...(pageUid ? [userStorageName(pageUid, "lb-search")] : [])];
  for (const n of known) idb.deleteDatabase(n);
  let listed: string[] = [];
  try {
    listed = idb.databases ? (await idb.databases()).map((d) => d.name ?? "") : [];
  } catch {
    /* no list: other users' stay, as on a browser without databases() */
  }
  const others = [...new Set(listed.filter(isUserDataKey))].filter((n) => !known.includes(n));
  for (const n of others) idb.deleteDatabase(n);
  return [...known, ...others];
}

/** Set by clearThisBrowser: the page's user is signed out on this browser for the rest of this
 *  page load (signing in again is a full navigation), so a poll still in flight at the sign-out
 *  submit must not put their now-playing copy back (search-cache.ts `ended` is the same guard
 *  for the search payloads, and search-cache.ts reads this flag beside it, so the signed-out 401
 *  and leaveForAnotherUser end the search copy too; finding 8349-2). */
let cleared = false;

/** True once clearThisBrowser ran in this page load. */
export function browserCleared(): boolean {
  return cleared;
}

/** This browser's stores: clearUserStorage over localStorage and sessionStorage, and every
 *  user's IndexedDB database (clearUserDatabases, off the caller's path). Called by the sign-out
 *  form before it submits, by the fetchers on the signed-out 401, and by a tab that finds the
 *  browser signed in as someone else. Storage that is unavailable (private mode, a server render)
 *  clears nothing. The metrics collector's buffer goes too (discardMetrics): Log out's soft
 *  navigation and the 401 keep the document and its pagehide/hide flush, which would send this
 *  user's breadcrumbs with whatever cookie the browser holds then, filed under that uid
 *  (finding 70644-1). */
export function clearThisBrowser(pageUid?: string): string[] {
  cleared = true;
  discardMetrics();
  try {
    if (typeof indexedDB !== "undefined") void clearUserDatabases(indexedDB, pageUid).catch(() => {});
  } catch {
    /* IndexedDB unreachable: nothing stored there to clear */
  }
  try {
    return clearUserStorage([localStorage, sessionStorage]);
  } catch {
    return [];
  }
}

/** A user-data name that is not the page user's: another user's per-user name, or a bare name
 *  written before Phase 1. */
function isOtherUsersKey(key: string, pageUid: string): boolean {
  if (!isUserDataKey(key)) return false;
  return !USER_DATA_NAMES.some((n) => (n.endsWith(":") ? key.startsWith(`${n}@${pageUid}`) : key === `${n}@${pageUid}`));
}

/** Remove every user-data key in the given stores that is not the page user's. Keys removed. */
export function clearOtherUsersStorage(stores: KeyedStorage[], pageUid: string): string[] {
  const removed: string[] = [];
  for (const s of stores) {
    const keys: string[] = [];
    for (let i = 0; i < s.length; i++) {
      const k = s.key(i);
      if (k !== null && isOtherUsersKey(k, pageUid)) keys.push(k);
    }
    for (const k of keys) {
      s.removeItem(k);
      removed.push(k);
    }
  }
  return removed;
}

/** Delete every user-data IndexedDB database that is not the page user's: the bare name by name,
 *  others' from indexedDB.databases(), which a browser without it cannot list (as in
 *  clearUserDatabases). Names deleted. */
export async function clearOtherUsersDatabases(idb: Databases, pageUid: string): Promise<string[]> {
  const listed = idb.databases ? (await idb.databases()).map((d) => d.name ?? "") : [];
  const names = [...new Set(["lb-search", ...listed.filter((n) => isOtherUsersKey(n, pageUid))])];
  for (const n of names) idb.deleteDatabase(n);
  return names;
}

/** The (app) shell's first effect (lane 71737 F3): a browser that signs someone in keeps no other
 *  user's data, whichever page the sign-in started from (/join and /reconnect clear too, but a
 *  session can begin where nothing cleared: a previous user's session lapsed or ended on another
 *  device). The page user's own names stay. */
export function clearOtherUsers(pageUid: string): string[] {
  try {
    if (typeof indexedDB !== "undefined") void clearOtherUsersDatabases(indexedDB, pageUid).catch(() => {});
  } catch {
    /* IndexedDB unreachable: nothing stored there to clear */
  }
  try {
    return clearOtherUsersStorage([localStorage, sessionStorage], pageUid);
  } catch {
    return [];
  }
}

// Until when this tab's own Log out or Disconnect is under way (markLeaving): its redirect is
// coming, and a 401 that the action's own effect causes must not send the tab to /login first.
let leavingUntil = 0;

/** Called by the Log out and Disconnect forms as they submit. */
export function markLeaving(now = Date.now()): void {
  leavingUntil = now + 30_000;
}

/** For the app's own fetchers: leave for the account now signed in if the response says the
 *  page's user is not it (requireRouteTabUser). Clear this browser's user data if the response says the
 *  session is gone, then leave for sign-in: /reconnect when the grant is what died, /login
 *  otherwise, so a tab whose session ended elsewhere stops looking alive (lane 71786 F4).
 *  Anything else (a 5xx, a 503, a plain 401) clears nothing. */
export function clearIfSignedOut(
  res: { status: number; headers: { get(name: string): string | null } },
  pageUid: string,
): void {
  if (res.status === 409 && res.headers.get(OTHER_USER_HEADER) === "1") return leaveForAnotherUser(pageUid);
  if (!isSignedOutResponse(res)) return;
  clearThisBrowser(pageUid);
  if (Date.now() < leavingUntil || typeof location === "undefined") return;
  location.assign(res.headers.get(RECONNECT_HEADER) === "1" ? "/reconnect" : "/login");
}

/** For a tab whose server answers name another user (namesAnotherUser): the previous user is
 *  signed out on this browser, so their data goes as at a sign-out, and the page reloads (or goes
 *  Home, OWN_PAGES) so the (app) layout renders for whoever the cookie names now. Until then the tab would show, cache
 *  and relay the new user's answers under the old user's names (multi-user PLAN §6.2 layer 6).
 *  The metrics buffer goes too: the reload's pagehide would send the previous user's breadcrumbs
 *  with the new user's cookie, filed under the new uid (finding 70155-11). */
export function leaveForAnotherUser(pageUid: string): void {
  clearThisBrowser(pageUid);
  discardMetrics();
  try {
    sessionStorage.setItem(SWITCHED_KEY, String(Date.now()));
  } catch {
    /* no storage: the page reloads without the line */
  }
  if (OWN_PAGES.test(location.pathname)) location.replace("/home");
  else location.reload();
}

/** Pages that are one account's own: a playlist, a friend's page, the admin's two. Reloaded for the
 *  account now signed in, a playlist is read with that account's Spotify access and answers with an
 *  error note, and the admin's pages answer the bare 404, which shows no line. The tab goes Home. */
const OWN_PAGES = /^\/(playlists\/|friends\/|admin(\/|$)|usage(\/|$))/;

// Device-level: when this tab reloaded for another account, so the page after it can say so once.
const SWITCHED_KEY = "lb-switched-at";
const SWITCHED_MS = 30_000;

/** True once, on the page leaveForAnotherUser reloaded. An older stamp (the reload landed on /login)
 *  is dropped unsaid. */
export function takeSwitched(now = Date.now()): boolean {
  try {
    const at = Number(sessionStorage.getItem(SWITCHED_KEY) ?? 0);
    sessionStorage.removeItem(SWITCHED_KEY);
    return at > 0 && now - at < SWITCHED_MS;
  } catch {
    return false;
  }
}
