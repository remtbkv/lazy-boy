// Spotify's 403 for a playlist this app may not read: in development mode, any other account's
// (GOTCHAS.md). Shown by the playlist page (<Tracks> and its cold header read) and by Merge when a
// source playlist's read is refused (finding 8362-2).
export const FORBIDDEN_PLAYLIST =
  "This playlist belongs to another account, so Spotify won't let this app read its tracks. Sorry, the API update is bad.";

// What a toast or page says when Spotify refuses a call (Rem's call 3, Dec 23, 2026): never
// Spotify's own text or JSON. A sentence names the cause only where the app knows it for sure;
// the status and body go to the server's log instead (actions.ts logRefusal).
// Spotify's 404 on a playlist read: the playlist was deleted.
export const PLAYLIST_GONE = "That playlist no longer exists.";
// A 429 is the app's own pacing falling short, never Spotify's fault, so it says only to retry.
export const TRY_AGAIN_SHORTLY = "Try again shortly.";
// Anything else: a 5xx, a refusal the app cannot name.
export const SOMETHING_WENT_WRONG = "Something went wrong. Try again in a minute.";

// The sentences above that a caller already chose for a refusal it knows the cause of.
const NAMED = new Set([FORBIDDEN_PLAYLIST, PLAYLIST_GONE]);

/** The user's sentence for a Spotify refusal: a sentence the app named it with, else by status. */
export function refusalText(status: number, message: string): string {
  if (NAMED.has(message)) return message;
  return status === 429 ? TRY_AGAIN_SHORTLY : SOMETHING_WENT_WRONG;
}
