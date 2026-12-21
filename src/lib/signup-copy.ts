// Every line a person reads on "/"'s sign-up screens (lane 72094), one string per line so a wording
// change is a one-line edit. The T numbers are the tags on Rem's review page
// (~/lazyboy-review/2026-12-21_signup-flow/index.html), where he chooses the final wording; a line
// with no tag is not on that page.
//   screen 3: Spotify refused the account and this browser holds no request yet: the form
//   screen 4: the request is waiting
//   screen 5: the request was declined or ran out
// Two screens are not on the page: an approved request (the sign-in starts by itself) and an
// approved request Spotify still refused (the e-mail typed is not the account's).

export const SIGNUP_COPY = {
  form: {
    title: "Almost there", // T5
    sub: "Tell Rem who you are so he can let you in.", // T6
    name: "Name", // T7
    email: "Spotify account e-mail", // T8
    button: "Send request", // T9
  },
  pending: {
    title: "Request sent for app access!", // T10, Rem's words (Dec 21, 12:32 AM)
    note: "I have to manually whitelist you, per spotify api rules. Will do at my earliest convenience.", // T11, Rem's words
  },
  declined: {
    title: "Rem couldn't add you this time.", // T12
    note: "Your request was declined or ran out. You can send a new one.", // T13
    button: "Connect Spotify", // T14
  },
  approved: {
    title: "You're in.",
    note: "Taking you to Spotify to connect your account.",
    button: "Connect Spotify",
  },
  mismatch: {
    // Two causes look the same to the app: Spotify's allowlist does not have the account yet (invite.mjs
    // approves before Rem adds it there), or the person signed in with another Spotify account.
    note: "You're approved, but Spotify hasn't let this account in yet. Try Connect Spotify again in a few minutes. If you typed a different e-mail than your Spotify account uses, send the right one below.",
    button: "Connect Spotify",
  },
  // The form's refusals (POST /api/join's ?error= codes, and the join link's).
  errors: {
    email: "That doesn't look like an e-mail address.", // T15
    name: "That name is too long.", // T16
    busy: "Too many requests just now. Try again in an hour.", // T17
    waiting: "Too many requests are waiting for Rem just now. Try again in a few days.", // T18
    full: "Lazy Boy is full: Spotify lets it have six people, Rem included.", // T19
    unavailable: "Something went wrong on our side. Try again in a minute.", // T20
    link: "That link has expired or was already used. If you've connected before, sign in. Otherwise ask Rem for a new one.",
  },
} as const;

export type SignupError = keyof typeof SIGNUP_COPY.errors;

export const isSignupError = (code: unknown): code is SignupError =>
  typeof code === "string" && Object.hasOwn(SIGNUP_COPY.errors, code);
