// The gate for every server action and route handler that changes something for the signed-in user.
// The cookie says who the browser is signed in as now; the page says whom it was rendered for. A tab
// opened as A, in a browser since signed in as B, would act as B, so it is refused before any read or
// write, and the tab reloads for B (lib/tab-action.ts; user-storage.ts leaveForAnotherUser).
//   - an action takes the page's uid (useUid) as its first argument and calls requireTabUser;
//   - a route reads it from the PAGE_USER_HEADER its fetcher sends and calls requireRouteTabUser.
//   - a page whose own render reads or writes with the user's Spotify access asks tabIsTheirs after its gate.
// A call that names nobody is refused too, except a page's: that is the page being opened. The uid is not a credential: it only ever refuses.
// tests/isolation/tab-user.test.ts lists every action and changing route, and fails on a new one that
// calls neither.
import "server-only";
import { headers } from "next/headers";
import { requireActionUser, requireRouteUser, type ActionRefusal, type Gate } from "@/lib/require-user";
import { OTHER_USER_HEADER, OTHER_USER_LINE, PAGE_USER_HEADER } from "@/lib/user-storage";

export type StaleTab = { ok: false; error: string; stale: true };

/** The sentence is for a tab of an older build, which shows `error` and does not know `stale`. */
export const STALE_TAB: StaleTab = { ok: false, error: OTHER_USER_LINE, stale: true };

export async function requireTabUser(pageUid: unknown): Promise<Gate | ActionRefusal | StaleTab> {
  const user = await requireActionUser();
  if ("ok" in user) return user;
  return user.uid === pageUid ? user : STALE_TAB;
}

export async function requireRouteTabUser(req: Request): Promise<Gate | Response> {
  const user = await requireRouteUser();
  if (user instanceof Response) return user;
  if (req.headers.get(PAGE_USER_HEADER) === user.uid) return user;
  return Response.json({ ok: false, error: "other-user" }, { status: 409, headers: { [OTHER_USER_HEADER]: "1" } });
}

/** False when the page is being rendered for a tab opened as someone else: a link pressed in A's tab once
 *  the browser is B's (user-storage.ts nameRouterFetches). The page then renders <OtherUsersTab /> and
 *  nothing else. A document load names nobody: it opens the page for whoever is signed in. */
export async function tabIsTheirs(uid: string): Promise<boolean> {
  const page = (await headers()).get(PAGE_USER_HEADER);
  return page === null || page === uid;
}
