// Public entry to the Spotify service layer.
//   const sp = spotifyClient(uid, await spotifyAccessTokenFor(uid))   // server-only; lib/auth.ts
//   const playlists = await sp.myPlaylists()
import type { Uid } from "@/lib/identity";
import { Service } from "./service";
import type { Patience, TokenSource } from "./client";

// `patient` opts the client into riding out rate limits — only for background bulk
// work (e.g. cleaning a playlist). Interactive callers omit it so they fail fast
// and let the UI degrade rather than hang. The cron's step passes "tick": no 429 retries.
// `token` is the request's access token for interactive use, or a getter returning a
// currently-valid one for background work that can outlive a single token (see
// actions.ts → refreshingToken).
// `owner` is the user the client acts for: each token must name them (TokenOwnerError
// otherwise) and each api_log row is tagged with them.
// `paceMs` spaces every send of this client at least that far apart (the library scans,
// LIBRARY_SCAN_PACE_MS in sync/library.ts); 0, the default, sends at once.
export function spotifyClient(
  owner: Uid,
  token: TokenSource,
  patient: Patience = false,
  source = "untagged",
  paceMs = 0,
): Service {
  return new Service(token, patient, source, owner, paceMs);
}

export { DeadlineError, SpotifyError, TokenOwnerError, spotifyCooldownMs } from "./client";
export type { OwnedToken, TokenSource } from "./client";
export type { Track, Playlist, SpotifyUser } from "./types";
export type { CompareEntry } from "./service";
export { SAVE_QUEUE_DEADLINE_MS } from "./service";
