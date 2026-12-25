// The wording editor's file edits, as pure functions over a module file's text: read its entries,
// and replace one entry's string with every other byte kept. The dev-only save route is the one
// caller (src/app/dev/wording/save/route.dev.ts); nothing here runs in production.
import { PLACEHOLDER } from "./core";

// One entry: `  HM12: "text",` on its own line.
const ENTRY = /^( +)([A-Z]+\d+)(: )("(?:[^"\\\n]|\\.)*")(,)$/gm;

/** A copy module's entries, read from its text. */
export function parseEntries(source: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of source.matchAll(ENTRY)) out[m[2]] = JSON.parse(m[4]) as string;
  return out;
}

/** What is typed, as stored: one line, no spaces at the ends beyond the ones the entry had. */
export function tidy(was: string, typed: string): string {
  const lead = /^\s*/.exec(was)![0];
  const tail = /\s*$/.exec(was)![0];
  return lead + typed.replace(/\s*\n\s*/g, " ").trim() + tail;
}

const names = (s: string) => new Set([...s.matchAll(PLACEHOLDER)].map((m) => m[1]));
const list = (xs: string[]) => xs.map((x) => `{${x}}`).join(" and ");

/** Why this edit cannot be saved, or null. Every `{name}` the code fills must still be there, spelled the same. */
export function refusal(was: string, now: string): string | null {
  if (!now.trim()) return "The text is empty. An empty line could not be clicked to change it back.";
  const [a, b] = [names(was), names(now)];
  const lost = [...a].filter((n) => !b.has(n));
  const added = [...b].filter((n) => !a.has(n));
  if (lost.length) return `${list(lost)} is missing: the app fills it in, so it has to stay, spelled the same.`;
  if (added.length) return `${list(added)} is not something the app fills in here. ${a.size ? `This text has ${list([...a])}.` : "This text has none."}`;
  if (/[{}]/.test(now.replace(PLACEHOLDER, ""))) return "There is a { or } on its own. Curly braces only go around a name the app fills in.";
  return null;
}

/** The module's text with `label`'s string replaced; throws when the file has no such entry. */
export function rewriteEntry(source: string, label: string, text: string): string {
  let hit = 0;
  const out = source.replace(ENTRY, (all, pad: string, l: string, colon: string, _old: string, comma: string) => {
    if (l !== label) return all;
    hit++;
    return pad + l + colon + JSON.stringify(text) + comma;
  });
  if (hit !== 1) throw new Error(`${label}: ${hit} entries in the file`);
  return out;
}

// src/content/greetings.md: each `- ` line is a greeting, labeled GR1, GR2, ... from the top. Only \n
// ends a line, as in Home's own reading of the file: to `.`, `^` and `$` a pasted U+2028 ends one too.
const GREETING = /(?<![^\n])([-*][^\S\n]+)(\S[^\n]*?)([^\S\n]*)(?![^\n])/g;

export function parseGreetings(md: string): Record<string, string> {
  return Object.fromEntries([...md.matchAll(GREETING)].map((m, i) => [`GR${i + 1}`, m[2]]));
}

export function rewriteGreeting(md: string, label: string, text: string): string {
  let i = 0;
  let hit = 0;
  const out = md.replace(GREETING, (all, dash: string, _old: string, tail: string) => {
    if (`GR${++i}` !== label) return all;
    hit++;
    return dash + text + tail;
  });
  if (hit !== 1) throw new Error(`${label}: no such greeting`);
  return out;
}
