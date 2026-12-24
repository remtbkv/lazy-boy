import type { Metadata } from "next";
import Link from "next/link";
import { legal } from "@/lib/copy/legal";
import { rich } from "@/lib/copy/rich";
import { TERMS_DATE } from "@/lib/terms";

export const metadata: Metadata = { title: legal("LG56") };

// The end-user agreement Spotify's Developer Terms (Section V) require: the "Spotify" section
// restates its minimum terms in one short paragraph (Rem's text, Dec 23, 2026) and links Spotify's own.
export default function TermsPage() {
  return (
    <>
      <h1>{legal("LG1")}</h1>
      <p>{legal("LG44", { date: TERMS_DATE })}</p>
      <p>{rich(legal, "LG45", { privacy: <Link href="/privacy">{legal("LG2")}</Link> })}</p>

      <h2>{legal("LG46")}</h2>
      <ul>
        <li>{legal("LG47")}</li>
        <li>{legal("LG48")}</li>
        <li>{legal("LG49")}</li>
        <li>{legal("LG50")}</li>
        <li>{rich(legal, "LG51", { privacy: <Link href="/privacy">{legal("LG2")}</Link> })}</li>
      </ul>

      <h2>{legal("LG52")}</h2>
      {/* One short paragraph in small text (Rem, Dec 23, 2026: "you can shorten it down to a few lines
          ... Or just make it really small"), with the words Spotify's Developer Terms Section V item 11
          requires (review of fix/72724-pages; Rem's text, Dec 24): no warranties or representations on
          Spotify's behalf and implied ones disclaimed, named; no modifying or derivative works; no
          decompiling, reverse-engineering, disassembling or reducing to source code, to the full extent
          the law allows; Lazy Boy responsible and no third party, Spotify included, liable; Spotify a
          third-party beneficiary that may enforce directly. */}
      <p className="text-xs">{rich(legal, "LG53", { spotifyTerms: <a href="https://www.spotify.com/legal/end-user-agreement/">{legal("LG5")}</a> })}</p>

      <h2>{legal("LG54")}</h2>
      <p>
        {rich(legal, "LG55", {
          privacy: <Link href="/privacy">{legal("LG2")}</Link>,
          email: <a href="mailto:remtbkv@gmail.com">remtbkv@gmail.com</a>,
        })}
      </p>
    </>
  );
}
