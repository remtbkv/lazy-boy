// Server-only helper: an authed Spotify service bound to the gated user's token.
// With no token (the row is gone) it redirects to /login (the page gates send a dead grant,
// a session with `error` set, to /reconnect; this check runs after them and keeps /login)
// instead of throwing, so pages don't surface noisy auth errors. A failed token READ throws
// instead: the user is still signed in, so an action shows it as an error and a page as its
// error boundary, never a trip to /login (8024-5, lane 8074).
import "server-only";
import { redirect } from "next/navigation";
import { readSpotifyAccessToken } from "@/lib/auth";
import type { Uid } from "@/lib/identity";
import { spotifyClient } from "@/lib/spotify";

export async function getSpotify(uid: Uid, source = "action") {
  // The gate FIRST (requirePageUser/requireActionUser, whose auth() runs the jwt callback that
  // refreshes an expired token and publishes it), then the token. Never parallelize the two.
  const accessToken = await readSpotifyAccessToken(uid).catch((e: unknown) => {
    throw new Error("Couldn't read your Spotify session. Try again in a moment.", { cause: e });
  });
  if (!accessToken) {
    redirect("/login");
  }
  return spotifyClient(uid, accessToken, false, source);
}
