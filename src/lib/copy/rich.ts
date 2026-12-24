import { createElement, Fragment, type ReactNode } from "react";
import { PLACEHOLDER, type Names, type Say } from "./core";
import { marks } from "./marker";

/** A string with elements in it, a link inside a sentence: each `{name}` becomes its node.
 *  rich(auth, "AU3", { terms: <Link href="/terms">{auth("AU4")}</Link>, ... }) */
export function rich<T extends Record<string, string>, K extends keyof T & string>(
  say: Say<T>,
  label: K,
  nodes: Record<Names<T[K]>, ReactNode>,
): ReactNode {
  const [open, close] = marks(label);
  const by = nodes as Record<string, ReactNode>;
  // split() with a capture group: text, name, text, name, ..., text.
  const parts: ReactNode[] = say.entries[label].split(PLACEHOLDER).map((s, i) => (i % 2 ? by[s] : s));
  parts[0] = open + parts[0];
  parts[parts.length - 1] += close;
  return createElement(Fragment, null, ...parts);
}
