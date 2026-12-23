"use client";
// The track menu's "Queue for <friend>" items (docs/FRIENDS.md §6): the signed-in person's linked
// friends, read when the menu opens; nothing renders when there are none.
import { useEffect, useState, type ReactNode } from "react";
import { linkedFriendsAction } from "@/app/(app)/friends/actions";

export type MenuFriend = { uid: string; name: string };

export function QueueForFriend({ children }: { children: (f: MenuFriend) => ReactNode }) {
  const [friends, setFriends] = useState<MenuFriend[]>([]);
  useEffect(() => {
    let live = true;
    linkedFriendsAction()
      .then((r) => {
        if (live && r.ok) setFriends(r.friends);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);
  return <>{friends.map(children)}</>;
}
