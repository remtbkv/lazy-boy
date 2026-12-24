// /login: the sign-in, the consent line under it, and what it says when a sign-in fails.
import { copyOf } from "./core";

export const auth = copyOf({
  AU1: "Do more things with Spotify",
  AU2: "Connect Spotify",
  AU3: "By connecting your Spotify account you agree to the {terms} and the {privacy}. Lazy Boy is responsible for what happens with your Spotify data. Not that it does anything.",
  AU4: "Terms",
  AU5: "Privacy Policy",
  AU6: "Sign-in didn't finish. Try again.",
  AU7: "Lazy Boy is invite-only, and Spotify doesn't know this account yet. Ask to join first.",
  AU8: "Spotify didn't answer just now, so sign-in couldn't finish. Try again in a minute.",
  AU9: "This browser doesn't have your invite. Open the link Rem sent you on this device, then connect again. Lost it? Ask Rem for a new one.",
  AU10: "Spotify didn't say which account this is, so Lazy Boy can't sign it in. Try again later.",
  AU11: "This account is paused. Ask Rem.",
  AU12: "This account was deleted. Ask Rem for a new invite.",
  AU13: "This account was deleted on {date}. Ask Rem for a new invite.",
});
