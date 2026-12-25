"use client";

// The signed-in user's uid in the browser (multi-user PLAN §6.2 layer 6). The (app) layout
// renders it from its gate; every storage, channel and lock name that holds the user's data is
// built from it (userStorageName), and every payload is checked against it (bodyIsFor). The
// uid is not a credential: it names the user to their own pages and nothing else.
import { createContext, useContext, useEffect, useState } from "react";
import { leaveForAnotherUser, nameRouterFetches, openTabFor } from "@/lib/user-storage";

const UserContext = createContext<string | null>(null);

/** The tab keeps the user it was opened for. A router.refresh(), or the reply to any action whose
 *  request renewed the session cookie, can render the layout again for whoever is signed in by then:
 *  the tab would become B's with no reload, and act as B with A's state still in it (lane 0780). It
 *  reloads instead, and until then its calls name A and are refused (lib/tab-user.ts). The same holds
 *  when the layout goes and comes back as B's in one document (openTabFor). */
export function UserProvider({ uid, children }: { uid: string; children: React.ReactNode }) {
  const [mine] = useState(() => openTabFor(uid));
  useEffect(() => {
    if (uid !== mine) leaveForAnotherUser(mine);
  }, [uid, mine]);
  useEffect(() => nameTab(mine), [mine]);
  return <UserContext.Provider value={mine}>{children}</UserContext.Provider>;
}

// Once per document: its user never changes (openTabFor).
let named = false;
function nameTab(uid: string): void {
  if (named) return;
  named = true;
  nameRouterFetches(window, uid);
}

/** What a page renders when the tab asking for it was opened for someone else (tabIsTheirs). */
export function OtherUsersTab() {
  const uid = useUid();
  useEffect(() => leaveForAnotherUser(uid), [uid]);
  return null;
}

/** The page's user. Throws outside the (app) layout, where no user is signed in. */
export function useUid(): string {
  const uid = useContext(UserContext);
  if (!uid) throw new Error("useUid() outside the (app) layout's UserProvider");
  return uid;
}
