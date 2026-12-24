import type { Metadata } from "next";
import Link from "next/link";
import { legal } from "@/lib/copy/legal";
import { rich } from "@/lib/copy/rich";
import { TERMS_DATE } from "@/lib/terms";

export const metadata: Metadata = { title: legal("LG43") };

// Every statement here must be true of the code as it runs today (Spotify Developer Terms,
// Section V: "a complete and accurate disclosure"). Change the code, change this page, and move
// TERMS_VERSION (src/lib/terms.ts) so the next person to join accepts the new text.
export default function PrivacyPage() {
  return (
    <>
      <h1>{legal("LG2")}</h1>
      <p>{legal("LG6", { date: TERMS_DATE })}</p>
      <p>{rich(legal, "LG7", { terms: <Link href="/terms">{legal("LG1")}</Link> })}</p>

      <h2>{legal("LG8")}</h2>
      <ul>
        <li>{legal("LG9")}</li>
        <li>{legal("LG10")}</li>
        <li>{legal("LG11")}</li>
        <li>{legal("LG12")}</li>
        <li>{legal("LG13")}</li>
        <li>{legal("LG14")}</li>
        <li>{legal("LG15")}</li>
        <li>{legal("LG16")}</li>
        <li>{legal("LG17")}</li>
      </ul>
      <p>{legal("LG18")}</p>

      <h2>{legal("LG19")}</h2>
      <p>{legal("LG20")}</p>

      <h2>{legal("LG21")}</h2>
      <p>{legal("LG22")}</p>

      <h2>{legal("LG23")}</h2>
      <ul>
        <li>{legal("LG24")}</li>
        <li>{legal("LG25")}</li>
        <li>{legal("LG26")}</li>
        <li>{legal("LG27")}</li>
        <li>{legal("LG28")}</li>
        <li>{legal("LG29")}</li>
        <li>{legal("LG30")}</li>
      </ul>

      <h2>{legal("LG31")}</h2>
      <p>{legal("LG32")}</p>
      <p>{legal("LG33")}</p>
      <p>{legal("LG34")}</p>

      <h2>{legal("LG35")}</h2>
      <p>{rich(legal, "LG36", { logOut: <strong>{legal("LG3")}</strong> })}</p>

      <h2>{legal("LG37")}</h2>
      <p>
        {rich(legal, "LG38", {
          disconnect: <strong>{legal("LG4")}</strong>,
          page: <Link href="/disconnect">/disconnect</Link>,
          apps: <a href="https://www.spotify.com/account/apps/">spotify.com/account/apps</a>,
          email: <a href="mailto:remtbkv@gmail.com">remtbkv@gmail.com</a>,
        })}
      </p>

      <h2>{legal("LG39")}</h2>
      <p>{legal("LG40")}</p>

      <h2>{legal("LG41")}</h2>
      <p>{rich(legal, "LG42", { email: <a href="mailto:remtbkv@gmail.com">remtbkv@gmail.com</a> })}</p>
    </>
  );
}
