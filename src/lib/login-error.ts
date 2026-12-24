// What /login says when sign-in fails. The code is the `error` query parameter that Auth.js
// (pages.error = "/login") or the signIn callback (SpotifyNotRegistered, SpotifyUnavailable and
// the app database's refusals, identity-read.ts) puts on the URL; `on` is a deleted account's date.
// Worded for a friend (lane 71715's onboarding design, section 2); a code with no message of its
// own gets the generic line, and loginErrorCode gives the page the code to show apart, for Rem.
import { signInRefusalMessage } from "@/lib/identity-read";
import { auth } from "@/lib/copy/auth";

export function loginErrorMessage(code: string | undefined, on?: string): string | null {
  if (!code) return null;
  if (code === "SpotifyNotRegistered") {
    return auth("AU7");
  }
  if (code === "SpotifyUnavailable") return auth("AU8");
  if (code === "AccessDenied") {
    return auth("AU9");
  }
  return signInRefusalMessage(code, on) ?? auth("AU6");
}

/** The code to print beside the generic line, small and muted: only for a code that got that
 *  line, and only when it looks like one of Auth.js's (letters, digits, `_` and `-`, at most 40),
 *  so the URL cannot put a sentence on the page. */
export function loginErrorCode(code: string | undefined, on?: string): string | null {
  if (!code || loginErrorMessage(code, on) !== auth("AU6")) return null;
  return /^[A-Za-z0-9_-]{1,40}$/.test(code) ? code : null;
}
