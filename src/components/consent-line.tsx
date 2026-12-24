import Link from "next/link";
import { auth } from "@/lib/copy/auth";
import { rich } from "@/lib/copy/rich";

// The consent line under every Connect Spotify button (Rem's wording, Dec 21): Spotify's Developer
// Terms want the linking request to say the developer, not Spotify, is responsible for the data
// (71779 C5, lane 71794). /login and "/"'s sign-up screens (lane 72094) share this one copy.
export function ConsentLine() {
  return (
    <p className="mt-3 text-justify text-pretty text-xs text-muted-foreground [text-align-last:left] [&_a]:text-foreground [&_a]:underline [&_a]:underline-offset-4">
      {rich(auth, "AU3", {
        terms: <Link href="/terms">{auth("AU4")}</Link>,
        privacy: <Link href="/privacy">{auth("AU5")}</Link>,
      })}
    </p>
  );
}
