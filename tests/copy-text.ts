// The app's text for a test's expectation, by label: `toContain(copy("HM17"))`, and
// `copy("HM22", { name: "Mix" })` where the line has a value in it. Never the words themselves: Rem
// rewords the lines on /dev/wording, and a reworded line must not fail a test
// (copy-no-quoted-text.test.ts). The entry is looked up in every area, labels being unique.
import { copyOf } from "@/lib/copy/core";
import { account } from "@/lib/copy/account";
import { admin } from "@/lib/copy/admin";
import { auth } from "@/lib/copy/auth";
import { compare } from "@/lib/copy/compare";
import { errors } from "@/lib/copy/errors";
import { home } from "@/lib/copy/home";
import { legal } from "@/lib/copy/legal";
import { playlist } from "@/lib/copy/playlist";
import { playlists } from "@/lib/copy/playlists";
import { shell } from "@/lib/copy/shell";
import { signup } from "@/lib/copy/signup";

export const copy = copyOf({
  ...account.entries,
  ...admin.entries,
  ...auth.entries,
  ...compare.entries,
  ...errors.entries,
  ...home.entries,
  ...legal.entries,
  ...playlist.entries,
  ...playlists.entries,
  ...shell.entries,
  ...signup.entries,
});

const ENTITY: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#x27;" };
/** Text as React writes it into HTML, for an expectation on renderToString's own output. */
export const html = (text: string): string => text.replace(/[&<>"']/g, (c) => ENTITY[c]);

/** The way back, for a test that reads the page's words: `html.replace(ESCAPED, unescape)`. */
export const ESCAPED = /&(?:amp|lt|gt|quot|apos|#x27);/g;
export const unescape = (e: string): string => (e === "&apos;" ? "'" : Object.keys(ENTITY).find((c) => ENTITY[c] === e)!);

/** Text as a pattern that matches it, for an expectation that is a RegExp. */
export const re = (text: string): string => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** A pattern that matches a line with anything where its values go; `likeHtml` on renderToString's own output. */
export const like = (label: keyof typeof copy.entries): RegExp =>
  new RegExp(copy.entries[label].split(/\{\w+\}/).map(re).join("[^<]+?"));
export const likeHtml = (label: keyof typeof copy.entries): RegExp =>
  new RegExp(html(copy.entries[label]).split(/\{\w+\}/).map(re).join("[^<]+?"));
