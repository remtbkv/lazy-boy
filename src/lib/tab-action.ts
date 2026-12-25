// How a page calls an action gated by requireTabUser (lib/tab-user.ts).
import { settleAction } from "@/lib/home-recovery";
import { leaveForAnotherUser } from "@/lib/user-storage";

/** settleAction, except that a refusal because the browser is now signed in as someone else reloads
 *  the page for them and never answers, so the caller shows no error on the way out. */
export async function tabAction<T extends { ok: boolean }>(uid: string, p: Promise<T>): Promise<T | { ok: false; error: string }> {
  const r = await settleAction(p);
  if (!("stale" in r) || !r.stale) return r;
  leaveForAnotherUser(uid);
  return new Promise<never>(() => {});
}
