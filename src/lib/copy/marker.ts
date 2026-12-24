// The wording editor's hook into the copy functions. /dev/wording's frames set `wrap`, and every
// string then carries its label in invisible characters, which is how the editor knows which entry
// a piece of text on the page is. Nothing else sets it, so everywhere else a string is its text.
type Wrap = (label: string) => readonly [open: string, close: string];

const NONE = ["", ""] as const;
let wrap: Wrap | null = null;

export function setMarks(f: Wrap | null): void {
  wrap = f;
}

export const marks: Wrap = (label) => (wrap ? wrap(label) : NONE);
