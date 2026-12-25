"use client";

import { useEffect } from "react";
import { useUid } from "@/components/user-context";
import { toast } from "@/lib/toast";
import { clearOtherUsers, OTHER_USER_LINE, takeSwitched } from "@/lib/user-storage";

// The (app) shell's first visit in a browser deletes every other user's stored data (lane 71737 F3,
// PLAN.md §6.2 layer 6): a sign-in can start where no clear ran (/join, /reconnect, or a session
// that lapsed or ended on another device), and the previous user's library and history would stay
// readable in the storage inspector. The page user's own names stay.
export function ClearOtherUsers() {
  const uid = useUid();
  useEffect(() => {
    clearOtherUsers(uid);
    // This page is the reload of a tab that was another account's (leaveForAnotherUser): say why. After
    // this commit's effects, since the root layout's Toaster starts listening in a later one.
    if (takeSwitched()) setTimeout(() => toast.message(OTHER_USER_LINE), 0);
  }, [uid]);
  return null;
}
