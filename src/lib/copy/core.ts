// The app's wording: every string a person reads lives in one of this folder's area modules, as a
// labeled plain string ("HM12"), and code asks for it by label: home("HM12", { n }). Rem edits the
// strings in place on /dev/wording (npm run dev only), which rewrites the module files, so the
// format is fixed: one entry per line, `LABEL: "text",` with a double-quoted string
// (rewrite.ts; tests/copy-modules.test.ts holds every module to it). A label is never reused for
// another string. A plural is one entry per form. A `{name}` in the text is filled by the caller.
//
// A new area is a module beside these and its line in index.ts. Call the function while rendering
// or acting, never at module scope in client code: the editor swaps text under a running page.
import { marks } from "./marker";

/** The `{name}` placeholders of a string type. */
export type Names<S extends string> = S extends `${string}{${infer N}}${infer R}` ? N | Names<R> : never;
type Value = string | number;
type Args<S extends string> = [Names<S>] extends [never] ? [] : [vars: Record<Names<S>, Value>];

export type Say<T extends Record<string, string> = Record<string, string>> = {
  <K extends keyof T & string>(label: K, ...vars: Args<T[K]>): string;
  /** The area's strings by label, as the module file holds them. */
  readonly entries: T;
};

export const PLACEHOLDER = /\{(\w+)\}/g;

/** The text with each `{name}` replaced by its value; a name with no value stays as written. */
export function fill(text: string, vars: Record<string, Value> = {}): string {
  return text.replace(PLACEHOLDER, (all, name: string) => (Object.hasOwn(vars, name) ? String(vars[name]) : all));
}

/** One area's lookup function over its entries. */
export function copyOf<const T extends Record<string, string>>(entries: T): Say<T> {
  const say = (label: string, vars?: Record<string, Value>): string => {
    const [open, close] = marks(label);
    return open + fill(entries[label], vars) + close;
  };
  return Object.assign(say, { entries }) as unknown as Say<T>;
}
