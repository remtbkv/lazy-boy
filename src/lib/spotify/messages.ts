// Spotify's 403 for a playlist this app may not read: in development mode, any other account's
// (GOTCHAS.md). Shown by the playlist page (<Tracks> and its cold header read) and by Merge when a
// source playlist's read is refused (finding 8362-2).
export const FORBIDDEN_PLAYLIST =
  "This playlist belongs to another account, so Spotify won't let this app read it.";

// What a toast or page says when Spotify refuses a call (Rem's call 3, Dec 23, 2026): never
// Spotify's own text or JSON. A sentence names the cause only where the app knows it for sure;
// the status and body go to the server's log instead (lib/server-error-log.ts).
// Spotify's 404 on a playlist read the app knows was readable: the playlist was deleted. Spotify
// also answers 404 for a playlist it does not serve this app, so lib/missing-playlist.ts picks
// this sentence only for a playlist the user owns or whose tracks the app has read before.
export const PLAYLIST_GONE = "That playlist no longer exists.";
// A 429 is the app's own pacing falling short, never Spotify's fault, so it says only to retry.
export const TRY_AGAIN_SHORTLY = "Try again shortly.";
// Anything else: a 5xx, a refusal the app cannot name.
export const SOMETHING_WENT_WRONG = "Something went wrong. Try again in a minute.";

// An error whose message is one of the app's own sentences for the user (a refused pick, a held
// lock, no active device): actions.ts's fail() shows it. Any other error that is not a Spotify
// refusal ("fetch failed", an abort, Save queue's stall) shows SOMETHING_WENT_WRONG and its text
// goes to the server's log (review of lane 72721, item 6).
export class ShownError extends Error {}

// The sentences above that a caller already chose for a refusal it knows the cause of.
const NAMED = new Set([FORBIDDEN_PLAYLIST, PLAYLIST_GONE]);

/** The user's sentence for a Spotify refusal: a sentence the app named it with, else by status. */
export function refusalText(status: number, message: string): string {
  if (NAMED.has(message)) return message;
  return status === 429 ? TRY_AGAIN_SHORTLY : SOMETHING_WENT_WRONG;
}

// PROPOSED WORDING, pending Rem (lane 72780); change it here only. Added after the failure's own sentence when Merge,
// Save diff or Clean could not take its unfinished playlist back off Spotify.
export const PLAYLIST_LEFT = "A half-made playlist may still be in your Spotify library.";

/** Marks a fill's error whose playlist could not be unfollowed. The error stays the same one, status included. */
export function markPlaylistLeft(e: unknown): void {
  if (e instanceof Error) Object.assign(e, { playlistLeft: true });
}
/** `text`, followed by PLAYLIST_LEFT when `e` is marked. */
export function withPlaylistLeft(e: unknown, text: string): string {
  return e instanceof Error && "playlistLeft" in e ? `${text} ${PLAYLIST_LEFT}` : text;
}
