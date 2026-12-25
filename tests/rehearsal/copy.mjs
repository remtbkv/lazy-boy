// The app's text by label for the rehearsal's scripts, read out of src/lib/copy's files: plain node
// cannot import those modules (they import each other without an extension). Names a control the way
// tests/copy-text.ts does, so a reworded line needs no edit here.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DIR = fileURLToPath(new URL("../../src/lib/copy/", import.meta.url));
const LINES = new Map(
  readdirSync(DIR).flatMap((f) => [...readFileSync(DIR + f, "utf8").matchAll(/^ +([A-Z]+\d+): ("(?:[^"\\\n]|\\.)*"),$/gm)].map((m) => [m[1], JSON.parse(m[2])])),
);

export function copy(label) {
  if (!LINES.has(label)) throw new Error(`no line is labeled ${label}`);
  return LINES.get(label);
}
