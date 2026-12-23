import Link from "next/link";

// The consent line under every Connect Spotify button (Rem's wording, Dec 21): Spotify's Developer
// Terms want the linking request to say the developer, not Spotify, is responsible for the data
// (71779 C5, lane 71794). /login and "/"'s sign-up screens (lane 72094) share this one copy.
export function ConsentLine() {
  return (
    <p className="mt-3 text-justify text-pretty text-xs text-muted-foreground [text-align-last:center] [&_a]:text-foreground [&_a]:underline [&_a]:underline-offset-4">
      By connecting your Spotify account you agree to the <Link href="/terms">Terms</Link>{" "}
      and the <Link href="/privacy">Privacy Policy</Link>. Lazy Boy is responsible for what
      happens with your Spotify data. It goes nowhere. But rest assured your data stays with you.
    </p>
  );
}
