import { readFriendsView } from "@/lib/app-db";
import { friendsLinkingOn, signupsMode } from "@/lib/identity";
import { requirePageUser } from "@/lib/require-user";
import { FriendsClient } from "./friends-client";

// Friends (docs/FRIENDS.md): link with a friend by code, number and accept; compare libraries and
// playlists; queue a song. The page reads only the signed-in person's own friend rows (their
// pairs, their code, the songs they sent and were sent); anything of a friend's library comes from
// the actions, through src/lib/friends/cross.ts.
export const dynamic = "force-dynamic";

export default async function FriendsPage() {
  // The page's own gate, before its first read (the layout's is not one: docs/SECURITY.md).
  const { uid } = await requirePageUser();
  const view = await readFriendsView(uid);
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-4 pb-24 pt-7 sm:px-6 sm:pt-9">
      <h1 className="den-display text-4xl leading-tight tracking-tight sm:text-5xl">Friends</h1>
      <FriendsClient view={view} on={signupsMode() === "invite"} linking={friendsLinkingOn()} />
    </main>
  );
}
