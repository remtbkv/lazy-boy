// Lane 70151 (finding 70124-12, test ported from lane 70124's audit). authz-doc.ts's gateLine
// took the first line in the file holding an entry's gate string, so docs/multi-user/AUTHZ.md
// gave logout's gate (actions.ts:66) for 16 other actions, and gated()'s line in
// history-actions.ts for the five actions that gate through gatedRead(). It now searches an
// action's own function, then the local helpers it calls. Reads source files only: no store,
// no fetch, no Spotify.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ENTRIES } from "./isolation/authz-registry";
import { gateLine } from "./isolation/authz-doc";

const root = path.resolve(__dirname, "..");
const lines = (p: string) => readFileSync(path.join(root, p), "utf8").split("\n");
const FN = /^(?:export )?(?:async )?function (\w+)/;

/** [first line, last line] (1-based) of the top-level function `fn` in `src`. */
function span(src: string[], fn: string): [number, number] | null {
  const start = src.findIndex((l) => l.match(FN)?.[1] === fn);
  if (start < 0) return null;
  let end = src.length;
  for (let i = start + 1; i < src.length; i++) {
    if (FN.test(src[i])) {
      end = i;
      break;
    }
  }
  return [start + 1, end];
}

describe("70124-12: AUTHZ's `Gate today` line for an action is in that action's own code", () => {
  const actions = ENTRIES.filter((e) => e.kind === "action" && e.gate && !e.gateFile);

  it("every gated server action's gate line falls inside its own function or a local helper it calls", () => {
    expect(actions.length).toBeGreaterThan(20);
    const wrong: string[] = [];
    for (const e of actions) {
      const src = lines(e.file);
      const fn = e.id.replace(/^action /, "");
      const own = span(src, fn)!;
      const body = src.slice(own[0] - 1, own[1]).join("\n");
      const locals = src.flatMap((l) => l.match(FN)?.[1] ?? []);
      const helpers = locals.filter((h) => h !== fn && new RegExp(`\\b${h}\\(`).test(body)).map((h) => span(src, h)!);
      const inScope = (n: number) => [own, ...helpers].some(([a, b]) => n >= a && n <= b);
      // The entry's own code (or a helper it calls) does hold the gate string, so a scoped
      // search has a line to report.
      const scoped = src.findIndex((l, i) => inScope(i + 1) && l.includes(e.gate!)) + 1;
      expect(scoped, `${e.id} has its gate in its own code`).toBeGreaterThan(0);
      const line = gateLine(e)!;
      if (!inScope(line)) wrong.push(`${fn}: gate line ${line}, function at ${own[0]}-${own[1]}, own gate at ${scoped}`);
    }
    console.log(`[70151] ${wrong.length} actions point outside their own code, e.g. ${JSON.stringify(wrong.slice(0, 3))}`);
    expect(wrong).toEqual([]);
  });

  it("control: a route, page, layout or Auth.js entry keeps the first line holding its gate in its gate file", () => {
    const others = ENTRIES.filter((e) => e.gate && (e.kind !== "action" || e.gateFile));
    expect(others.length).toBeGreaterThan(10);
    expect(others.some((e) => e.gateFile)).toBe(true);
    for (const e of others) {
      const first = lines(e.gateFile ?? e.file).findIndex((l) => l.includes(e.gate!)) + 1;
      expect(first, `${e.id} gate is in its file`).toBeGreaterThan(0);
      expect(gateLine(e), e.id).toBe(first);
    }
  });
});
