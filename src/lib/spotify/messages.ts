// Spotify's 403 for a playlist this app may not read: in development mode, any other account's
// (GOTCHAS.md). Shown by the playlist page (<Tracks> and its cold header read) and by Merge when a
// source playlist's read is refused (finding 8362-2).
export const FORBIDDEN_PLAYLIST =
  "This playlist belongs to another account, so Spotify won't let this app read its tracks. Sorry, the API update is bad.";
