// "/"'s sign-up screens (lane 72094). T5 to T20 are the tags on Rem's review page
// (~/lazyboy-review/2026-12-21_signup-flow/index.html); T21 was the old join link's line, gone
// since Dec 23. T22 on are lines that page does not have. lib/signup-copy.ts maps screens to labels.
import { copyOf } from "./core";

export const signup = copyOf({
  T5: "Almost there",
  T6: "Tell Rem who you are so he can let you in.",
  T7: "Name",
  T8: "Spotify account e-mail",
  T9: "Send request",
  T10: "Sent!",
  T11: "I have to manually whitelist you, per spotify api rules. Will do at my earliest convenience.",
  T12: "Rem couldn't add you.",
  T13: "Your request was declined or ran out. You can send a new one.",
  T14: "Connect Spotify",
  T15: "That doesn't look like an e-mail address.",
  T16: "That name is too long.",
  T17: "Too many requests just now. Try again in an hour.",
  T18: "Too many requests are waiting for Rem just now. Try again in a few days.",
  T19: "Lazy Boy is full: Spotify lets it have up to five new members.",
  T20: "Something went wrong on our side. Try again in a minute.",
  T22: "You're in.",
  T23: "Taking you to Spotify to connect your account.",
  T24: "Connect Spotify",
  T25: "Sorry, we ran into an issue.",
  T26: "Connect Spotify",
});
