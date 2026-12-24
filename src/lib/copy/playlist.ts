// One playlist's page.
import { copyOf } from "./core";

export const playlist = copyOf({
  PD1: "All playlists",
  // The title when the playlist's name could not be read.
  PD2: "Playlist",
  PD3: "{n} tracks",
  PD4: "Couldn't load this playlist right now. Refresh to try again.",
  PD5: "Couldn't load this playlist's tracks right now. Refresh to try again.",
  PD6: "Custom",
  PD7: "Title",
  PD8: "Artist",
  PD9: "Album",
  PD10: "Recently added",
  PD11: "{n} duplicate",
  PD12: "{n} duplicates",
  PD13: "duplicate",
  PD14: "Play",
  PD15: "Pause",
  // Remove from playlist's refusals (its menu item and other toasts are shell.ts's).
  PD16: "This playlist changed on Spotify. The list is refreshed; try again.",
  PD17: "This playlist has local files or episodes, so the other copy can't be put back in place. Remove it in Spotify.",
  PD18: "Spotify removed every copy and putting the other one back failed. Re-add it in Spotify.",
});
