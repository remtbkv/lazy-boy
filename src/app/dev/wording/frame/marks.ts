// A label written in characters nobody sees, around the text it names: how the editor knows which
// line of the copy modules a piece of the page is. Only the left-to-right mark, the zero-width
// joiner and the non-joiner are used: Chrome adds no letter-spacing to them, no line breaks at
// them, and trim() keeps them.
const EDGE = "\u200e";
const BITS = ["\u200c", "\u200d"];

const spell = (label: string) =>
  [...label].map((c) => [...c.charCodeAt(0).toString(2).padStart(7, "0")].map((b) => BITS[Number(b)]).join("")).join("");
const read = (bits: string) =>
  (bits.match(/.{7}/gu) ?? []).map((c) => String.fromCharCode(parseInt([...c].map((b) => BITS.indexOf(b)).join(""), 2))).join("");

export const open = (label: string) => EDGE + EDGE + spell(label) + EDGE;
export const close = (label: string) => EDGE + spell(label) + EDGE + EDGE;

export type Mark = { label: string; opens: boolean; start: number; end: number };

/** Every mark in a piece of text, in order. */
export function marksIn(text: string): Mark[] {
  const re = /\u200e\u200e([\u200c\u200d]+)\u200e|\u200e([\u200c\u200d]+)\u200e\u200e/g;
  return [...text.matchAll(re)].map((m) => ({
    label: read(m[1] ?? m[2]),
    opens: m[1] !== undefined,
    start: m.index,
    end: m.index + m[0].length,
  }));
}
