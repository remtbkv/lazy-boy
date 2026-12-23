// Songs a friend queued, delivered by the RECEIVER's own tick step with the receiver's own client
// (docs/FRIENDS.md §6 step 3): no other user's database or token is touched here. Also the send
// rule cross.ts's immediate try shares. No auth.ts import: the Zenbook tick worker bundles this.
import "server-only";
import { claimFriendSong, heldFriendSongs, settleFriendSong } from "@/lib/app-db";
import type { Uid } from "@/lib/identity";
import { SpotifyError } from "@/lib/spotify";

export type SendOutcome = "delivered" | "retry" | "premium" | "failed";

/** At most this many held songs per step. */
export const DELIVER_PER_STEP = 5;

/** Spotify's answer to a queue add, as a held row's next state. PREMIUM_REQUIRED from the reason
 *  only; any other 403, a 404 (no active device) or a 429 leaves it held; a timeout, network error
 *  or 5xx fails it, since a queue add cannot be repeated safely. */
export function sendOutcome(e: unknown): SendOutcome {
  if (!(e instanceof SpotifyError)) return "failed";
  if (e.status === 403) {
    let reason = "";
    try {
      reason = String(JSON.parse(e.message)?.error?.reason ?? "");
    } catch {
      /* not JSON */
    }
    return reason === "PREMIUM_REQUIRED" ? "premium" : "retry";
  }
  if (e.status === 404 || e.status === 429) return "retry";
  return "failed";
}

/** One claimed song's send; the row's next state is written here. */
export async function sendClaimed(id: string, uri: string, add: (uri: string) => Promise<void>): Promise<SendOutcome> {
  let outcome: SendOutcome;
  try {
    await add(uri);
    outcome = "delivered";
  } catch (e) {
    outcome = sendOutcome(e);
  }
  await settleFriendSong(id, outcome, Date.now());
  return outcome;
}

/** The receiver's step saw a player: send their held songs, oldest first, each claimed (the claim
 *  re-checks the link, both users' status and DND) and none started past the deadline. A song
 *  left held (no device, a rate limit) stops the rest until the next step. */
export async function deliverHeld(uid: Uid, add: (uri: string) => Promise<void>, deadline: number): Promise<number> {
  let delivered = 0;
  for (const row of await heldFriendSongs(uid, DELIVER_PER_STEP)) {
    if (Date.now() >= deadline) break;
    if (!(await claimFriendSong(row.id, uid, Date.now()))) continue;
    const o = await sendClaimed(row.id, row.uri, add);
    if (o === "delivered") delivered++;
    if (o === "retry") break;
  }
  return delivered;
}
