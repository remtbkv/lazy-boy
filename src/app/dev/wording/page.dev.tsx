import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { WordingEditor } from "./editor";

// /dev/wording: Rem changes the app's default wording where it shows (Dec 24, 2026: "make me a page
// ... where I can go in there and change the default wording and that would be saved there on the
// spot"). Every view of the app is a frame (frame/), with sample data and no store or Spotify, and a
// save rewrites the line in src/lib/copy (save/), so an edit is a change in git and goes live with
// the next release. `next dev` only: no build has this route (next.config.ts), and the 404 below
// holds if one ever did.
export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Wording" };

export default function WordingPage() {
  if (process.env.NODE_ENV === "production") notFound();
  return <WordingEditor />;
}
