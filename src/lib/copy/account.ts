// Leaving and coming back: /signed-out, /reconnect, /disconnect and /disconnected.
import { copyOf } from "./core";

export const account = copyOf({
  // /signed-out
  AC1: "You're logged out",
  AC2: "Your listening history is no longer being recorded.",
  AC3: "To start again, {signIn}.",
  AC4: "sign in",
  AC5: "Your history so far is still stored. To delete it, sign in and choose Disconnect.",
  // /reconnect
  AC6: "Spotify needs you to sign in again",
  AC7: "Lazy Boy stopped recording your listening. History up until then is still retained.",
  AC8: "Lazy Boy stopped recording your listening on {day} at {time}. History up until then is still retained.",
  AC9: "Connect Spotify",
  // /disconnect
  AC10: "Disconnect",
  AC11: "This is Rem's account, and nothing in Lazy Boy ever deletes its data. Log out stops the recording and signs out every browser.",
  AC12: "Disconnect closes your Lazy Boy account and deletes everything it holds about you, within five days. Lazy Boy keeps no backups of your data, so this cannot be undone. Download your history first if you want a copy.",
  AC13: "Download my history",
  AC14: "Preparing…",
  AC15: "Couldn't build the download. Try again.",
  AC16: "To confirm it's you, sign in with Spotify again first.",
  AC17: "Sign in again",
  AC18: "Type {word} to confirm",
  AC19: "Disconnect and delete my data",
  AC20: "Afterwards, remove Lazy Boy at spotify.com/account/apps: the app cannot do that for you.",
  AC21: "Sign in again first.",
  AC22: "Rem's account is never deleted.",
  AC23: "Type {word} to confirm.",
  AC24: "Couldn't disconnect this account. Ask Rem.",
  AC25: "Couldn't disconnect just now, and nothing was changed. Try again in a few minutes.",
  // /disconnected
  AC26: "Disconnected",
  AC27: "Your Lazy Boy account is closed and your Spotify is no longer being accessed.",
  AC28: "Everything it stored is removed in about five days.",
  AC29: "If you want to, navigate to {link} to remove app access for good.",
});
