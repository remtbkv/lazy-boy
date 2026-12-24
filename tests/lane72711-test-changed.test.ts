// Lane 72711: scripts/test-changed.mjs (`npm run test:changed`) picks the vitest files a change can
// affect. Known answers on a fixture tree, then one on the real repo.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { lintable } from "../scripts/lint-changed.mjs";
import { selectTests } from "../scripts/test-changed.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "lb-test-changed-"));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const put = (rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
put("src/lib/leaf.ts", "export const leaf = 1;\n");
// imports the leaf through the `@/` alias, multi-line
put("src/lib/mid.ts", 'import {\n  leaf,\n} from "@/lib/leaf";\nexport const mid = leaf + 1;\n');
put("src/lib/lone.ts", "export const lone = 3;\n");
put("src/app/(app)/den.css", ".x {}\n");
put("tests/helpers/h.ts", 'export { mid } from "../../src/lib/mid";\n');
put("tests/via-helper.test.ts", 'import { mid } from "./helpers/h";\nvoid mid;\n');
put("tests/dynamic.test.ts", 'const m = await import("@/lib/lone");\nvoid m;\n');
put("tests/reads-css.test.ts", 'readFileSync(path.join(root, "src/app/(app)/den.css"), "utf8");\n');
// spelled in two parts so this file does not itself read as a directory walker
put("tests/walks.test.ts", `for (const f of fs.${"readdir"}Sync("docs")) void f;\n`);
put("tests/unrelated.test.ts", "export {};\n");
put("ops/zenbook-meter/meter-proxy.mjs", "export {};\n");

const files = (changed: string[]) => selectTests(changed, root).vitest.map((v) => v.file).sort();

describe("72711: test:changed's selection", () => {
  it("a module two imports deep (alias, helper re-export) picks the test that imports it", () => {
    expect(files(["src/lib/leaf.ts"])).toEqual(["tests/via-helper.test.ts", "tests/walks.test.ts"]);
  });

  it("a dynamic import counts as an import", () => {
    expect(files(["src/lib/lone.ts"])).toEqual(["tests/dynamic.test.ts", "tests/walks.test.ts"]);
  });

  it("a file a test reads as text picks that test", () => {
    expect(files(["src/app/(app)/den.css"])).toEqual(["tests/reads-css.test.ts", "tests/walks.test.ts"]);
  });

  it("a changed test alone runs just that test", () => {
    expect(files(["tests/unrelated.test.ts"])).toEqual(["tests/unrelated.test.ts"]);
  });

  it("a harness change runs every test file and every other suite", () => {
    const sel = selectTests(["tests/setup.ts"], root);
    expect(sel.all).toBe(true);
    expect(sel.vitest).toHaveLength(5);
    expect(sel.tail.length).toBeGreaterThan(5);
  });

  it("an ops/zenbook-meter change picks the meter suites and no vitest file but the walker", () => {
    const sel = selectTests(["ops/zenbook-meter/meter-proxy.mjs"], root);
    expect(sel.tail.map((t) => t.cmd.join(" "))).toEqual([
      "node --test ops/zenbook-meter/meter-proxy.test.mjs",
      "node --test ops/zenbook-meter/meter-proxy-70212.test.mjs",
      "node --test ops/zenbook-meter/meter-proxy-70690.test.mjs",
      "node --test ops/zenbook-meter/meter-proxy-72738.test.mjs",
      "node --test ops/zenbook-meter/meter-proxy-72747.test.mjs",
      "python3 -m unittest discover -s ops/zenbook-meter",
    ]);
    expect(sel.vitest.map((v) => v.file)).toEqual(["tests/walks.test.ts"]);
  });

  it("on this repo, a change to src/lib/dock-motion.ts picks tests/dock-motion.test.ts, which imports it", () => {
    const sel = selectTests(["src/lib/dock-motion.ts"]);
    expect(sel.vitest).toContainEqual({ file: "tests/dock-motion.test.ts", why: "imports src/lib/dock-motion.ts" });
  });

  it("lint:changed lints only changed source files that still exist and eslint does not ignore", () => {
    expect(
      lintable(["src/lib/leaf.ts", "src/lib/gone.ts", "docs/x.md", "src/app/(app)/den.css", ".next/a.js", "next-env.d.ts"], root),
    ).toEqual(["src/lib/leaf.ts"]);
  });
});
