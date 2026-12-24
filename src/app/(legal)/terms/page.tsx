import type { Metadata } from "next";
import Link from "next/link";
import { TERMS_DATE } from "@/lib/terms";

export const metadata: Metadata = { title: "Terms of Use · Lazy Boy" };

// The end-user agreement Spotify's Developer Terms (Section V) require: the "Spotify" section
// restates its minimum terms in one short paragraph (Rem's text, Dec 23, 2026) and links Spotify's own.
export default function TermsPage() {
  return (
    <>
      <h1>Terms of Use</h1>
      <p>Last updated {TERMS_DATE}.</p>
      <p>
        By asking to join or connecting your Spotify account to Lazy Boy you agree to these terms
        and to the{" "}
        <Link href="/privacy">Privacy Policy</Link>. If you don&apos;t agree, don&apos;t connect.
      </p>

      <h2>The app</h2>
      <ul>
        <li>
          Lazy Boy is a free, non-commercial app run by Rem Turatbekov. It works with your Spotify
          account and can change your playlists, Liked Songs and playback when you ask it to.
        </li>
        <li>
          It is provided as is, with no warranty of any kind. It may have bugs, change, or stop
          working at any time, and Rem may end anyone&apos;s access.
        </li>
        <li>
          To the fullest extent the law allows, Rem is not liable for any loss or damage from using
          it, including changes it makes to your Spotify library.
        </li>
        <li>Use it only with your own Spotify account, and within Spotify&apos;s own terms.</li>
        <li>
          If you link with a friend, use what you see of their public playlists only for yourself, and queue
          songs for them only as a friend would; they can turn on Do not disturb or unlink at any
          time. The <Link href="/privacy">Privacy Policy</Link> says what a linked friend sees.
        </li>
      </ul>

      <h2>Spotify</h2>
      {/* One short paragraph in small text (Rem, Dec 23, 2026: "you can shorten it down to a few lines
          ... Or just make it really small"), with the words Spotify's Developer Terms Section V item 11
          requires (review of fix/72724-pages; Rem's text, Dec 24): no warranties or representations on
          Spotify's behalf and implied ones disclaimed, named; no modifying or derivative works; no
          decompiling, reverse-engineering, disassembling or reducing to source code, to the full extent
          the law allows; Lazy Boy responsible and no third party, Spotify included, liable; Spotify a
          third-party beneficiary that may enforce directly. */}
      <p className="text-xs">
        Lazy Boy is not made or endorsed by Spotify. Lazy Boy makes no warranties or representations on
        Spotify&apos;s behalf and disclaims all implied warranties about the Spotify Platform, Service and
        Content, including merchantability, fitness for a particular purpose and non-infringement. You may
        not modify or create derivative works based on them, or decompile, reverse-engineer, disassemble
        or otherwise reduce them to source code, to the full extent the law allows. Lazy Boy is
        responsible for Lazy Boy, and no third party, including Spotify, has any liability for it. Spotify
        is a third-party beneficiary of these terms and may enforce them directly.{" "}
        <a href="https://www.spotify.com/legal/end-user-agreement/">Spotify&apos;s terms</a>
      </p>

      <h2>Leaving</h2>
      <p>
        Lazy Boy has room for six people, Rem included, and Rem decides who joins. You can log out
        or disconnect at any time; the <Link href="/privacy">Privacy Policy</Link> says how, and
        what happens to your data. Questions go to{" "}
        <a href="mailto:remtbkv@gmail.com">remtbkv@gmail.com</a>.
      </p>
    </>
  );
}
