// Server-only helper: an authed Spotify service bound to the gated user's token.
// With no token (the row is gone) it redirects to /reconnect, as the page gates do for a dead
// grant (decision 20), instead of throwing, so pages don't surface noisy auth errors. A failed
// token READ throws instead: the user is still signed in, so an action shows it as an error and
// a page as its error boundary, never a trip away from the page (8024-5, lane 8074).
import "server-only";
import { redirect } from "next/navigation";
import { readSpotifyAccessToken } from "@/lib/auth";
import type { Uid } from "@/lib/identity";
import { spotifyClient } from "@/lib/spotify";
import type { Patience } from "@/lib/spotify/client";
import { ShownError } from "@/lib/spotify/messages";

// `patience` "tick": a 429 is answered at once, never waited out (the playlist page's header read).
export async function getSpotify(uid: Uid, source = "action", patience: Patience = false) {
  // The gate FIRST (requirePageUser/requireActionUser, whose auth() runs the jwt callback that
  // refreshes an expired token and publishes it), then the token. Never parallelize the two.
  const accessToken = await readSpotifyAccessToken(uid).catch((e: unknown) => {
    throw new ShownError("Couldn't read your Spotify session. Try again in a moment.", { cause: e });
  });
  if (!accessToken) {
    redirect("/reconnect");
  }
  return spotifyClient(uid, accessToken, patience, source);
}
