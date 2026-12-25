// The error page, the app's 404, and the sentences an action's toast shows when it is refused or
// fails (spotify/messages.ts names four of them).
import { copyOf } from "./core";

export const errors = copyOf({
  // The error page
  ER1: "Something went wrong",
  ER2: "Couldn't load this page right now. Try again in a moment.",
  ER3: "Your Spotify session expired. Please sign in again.",
  ER4: "Try again",
  ER5: "Back to sign in",
  ER6: "Reloading…",
  ER7: "One moment.",
  // The 404 inside the app
  ER8: "Nothing here. If you followed a link to a playlist, it may have been deleted.",
  // Spotify refused a read or a write (spotify/messages.ts)
  ER9: "This playlist belongs to another account, so Spotify won't let this app read it.",
  ER10: "That playlist no longer exists.",
  ER11: "Try again shortly.",
  ER12: "Something went wrong. Try again in a minute.",
  // The session
  ER13: "Couldn't confirm your session just now. Try again in a moment.",
  ER14: "Couldn't read your Spotify session. Try again in a moment.",
  ER15: "Spotify session expired — log out and back in.",
  ER16: "Not authenticated",
  // The connection, and actions with no sentence of their own
  ER17: "Couldn't reach the server — try again",
  ER18: "Something went wrong",
  // The player
  ER19: "Playback control failed",
  ER20: "Spotify Premium is required for playback.",
  ER21: "No active device — open Spotify and start playing on the device you want to control.",
  ER22: "Playback control needs Spotify Premium. If this account is Premium, log out and back in to refresh access.",
  ER23: "Spotify wouldn't start playback — open the Spotify app on the device you want and try again.",
  ER24: "Too many player commands in a minute. Wait a moment and try again.",
  ER25: "This playlist has no playable songs.",
  ER26: "This song isn't in the library yet.",
  // Liked Songs
  ER27: "Couldn't save — log out and back in to allow library changes.",
  ER28: "Couldn't save to Liked Songs.",
  // Merge and Clean
  ER29: "Too many library changes in a minute. Wait a moment and try again.",
  ER30: "Pick at least two playlists.",
  ER31: "Pick at most {n} playlists.",
  ER32: "A merge of these playlists is already running.",
  ER33: "A clean of this playlist is already running.",
  ER34: "Your library is still loading. Try Clean again in a few minutes.",
  // Save queue
  ER35: "Save Queue is busy. Wait a few minutes and try again.",
  ER36: "Save queue is already running.",
  ER37: "No active device — open Spotify and play a song first.",
  ER38: "Nothing to save from queue.",
  // The playlist Save queue makes; {time} is like "Jun 2, 2026, 3:25 PM"
  ER39: "Saved queue — {time}",
});
