// Which line of lib/copy/signup.ts each of "/"'s sign-up screens (lane 72094) shows. The strings are
// there, one per line, edited on /dev/wording; each is read as the screen renders. The T numbers are
// the tags on Rem's review page (~/lazyboy-review/2026-12-21_signup-flow/index.html), where he
// chooses the final wording; a line with no tag is not on that page.
//   screen 3: Spotify refused the account and this browser holds no request yet: the form
//   screen 4: the request is waiting
//   screen 5: the request was declined or ran out
// Two screens are not on the page: an approved request (the sign-in starts by itself) and an
// approved request Spotify still refused (the e-mail typed is not the account's).
import { signup } from "@/lib/copy/signup";

export const SIGNUP_COPY = {
  form: {
    get title() { return signup("T5"); },
    get sub() { return signup("T6"); },
    get name() { return signup("T7"); },
    get email() { return signup("T8"); },
    get button() { return signup("T9"); },
  },
  pending: {
    get title() { return signup("T10"); }, // Rem's words (Dec 22, 1:24 AM)
    get note() { return signup("T11"); }, // Rem's words
  },
  declined: {
    get title() { return signup("T12"); },
    get note() { return signup("T13"); },
    get button() { return signup("T14"); },
  },
  approved: {
    get title() { return signup("T22"); },
    get note() { return signup("T23"); },
    get button() { return signup("T24"); },
  },
  mismatch: {
    // Two causes look the same to the app: Spotify's allowlist does not have the account yet (invite.mjs
    // approves before Rem adds it there), or the person signed in with another Spotify account. One
    // short line (Rem, Dec 23: "why are they having a whole paragraph here").
    get note() { return signup("T25"); },
    get button() { return signup("T26"); },
  },
  // The form's refusals (POST /api/join's ?error= codes, and the join link's).
  errors: {
    get email() { return signup("T15"); },
    get name() { return signup("T16"); },
    get busy() { return signup("T17"); },
    get waiting() { return signup("T18"); },
    get full() { return signup("T19"); }, // Rem's words (Dec 23)
    get unavailable() { return signup("T20"); },
  },
};

// An old or unknown join link (the link route's ?error=link) still lands on the form, with no message
// (Rem, Dec 23: its line, T21, is gone). A used one, whose request is claimed, goes to /login instead
// (review of fix/72724-pages; api/join/link/route.ts).
export type SignupError = keyof typeof SIGNUP_COPY.errors | "link";

export const isSignupError = (code: unknown): code is SignupError =>
  typeof code === "string" && (code === "link" || Object.hasOwn(SIGNUP_COPY.errors, code));

/** The short message a refusal shows, or null for one that shows none (an old or unknown link). */
export const signupErrorLine = (code: SignupError): string | null => (code === "link" ? null : SIGNUP_COPY.errors[code]);
