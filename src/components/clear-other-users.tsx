"use client";

import { useEffect } from "react";
import { useUid } from "@/components/user-context";
import { clearOtherUsers } from "@/lib/user-storage";

// The (app) shell's first visit in a browser deletes every other user's stored data (lane 71737 F3,
// PLAN.md §6.2 layer 6): a sign-in can start where no clear ran (/join, /reconnect, or a session
// that lapsed or ended on another device), and the previous user's library and history would stay
// readable in the storage inspector. The page user's own names stay.
export function ClearOtherUsers() {
  const uid = useUid();
  useEffect(() => {
    clearOtherUsers(uid);
  }, [uid]);
  return null;
}
