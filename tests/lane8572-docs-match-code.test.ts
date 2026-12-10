// Lane 8572 (findings 7416-3 and 7416-4, from lane 7416's audit): three header comments say what the code does.
// 7416-3: lock-viewport.tsx said the lock is "Desktop only; the media query lives in den.css so mobile keeps
// normal flow", but den.css's `#den-root.den-locked` rule sits in no @media block ("All widths since 2026-08-12").
// 7416-4: hover-scroll.tsx and album-thumb.tsx said they were shared with a history table, but each has one
// importer (now-playing.tsx, track-list.tsx); Home's history table draws its own art and marquee.
// Reads source files only; no store, no fetch.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "..");
const read = (p: string) => fs.readFileSync(path.join(root, p), "utf8");

function srcFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...srcFiles(rel));
    else if (/\.(ts|tsx)$/.test(e.name)) out.push(rel);
  }
  return out;
}
const importers = (mod: string) =>
  srcFiles("src").filter((f) => read(f).includes(`from "@/components/${mod}"`));

/** Whether a selector's rule block opens inside an @media block (brace depth walk). */
function insideMedia(css: string, selector: string): boolean {
  const at = css.indexOf(`${selector} {`);
  expect(at, `${selector} rule exists`).toBeGreaterThan(-1);
  const stack: boolean[] = [];
  let i = 0;
  while (i < at) {
    if (css.startsWith("/*", i)) {
      i = css.indexOf("*/", i) + 2;
      continue;
    }
    const ch = css[i];
    if (ch === "{") {
      const from = Math.max(css.lastIndexOf("}", i - 1), css.lastIndexOf("{", i - 1)) + 1;
      const head = css.slice(from, i);
      stack.push(/@media/.test(head.replace(/\/\*[\s\S]*?\*\//g, "")));
    } else if (ch === "}") stack.pop();
    i++;
  }
  return stack.includes(true);
}

describe("7416-3: lock-viewport's comment matches den.css", () => {
  it("the den-locked rule applies at all widths, and the comment says so", () => {
    const css = read("src/app/(app)/den.css");
    expect(insideMedia(css, "#den-root.den-locked")).toBe(false);
    const comment = read("src/app/(app)/home/lock-viewport.tsx");
    expect(comment).not.toMatch(/Desktop only/);
    expect(comment).not.toMatch(/media query lives in den\.css/);
    expect(comment).toMatch(/all widths/);
  });
});

describe("7416-4: the shared-by lines name the real importers", () => {
  it("HoverScroll: the comment names its one importer and no history table", () => {
    expect(importers("hover-scroll")).toEqual(["src/components/now-playing.tsx"]);
    const text = read("src/components/hover-scroll.tsx");
    expect(text).not.toMatch(/history table/);
    expect(text).toMatch(/now-playing\.tsx/);
  });
  it("AlbumThumb: the comment names its one importer and no history table", () => {
    expect(importers("album-thumb")).toEqual(["src/components/track-list.tsx"]);
    const text = read("src/components/album-thumb.tsx");
    expect(text).not.toMatch(/listening-history table/);
    expect(text).toMatch(/track-list\.tsx/);
  });
});
