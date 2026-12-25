// Review 72774 of feat/72762-wording-editor (dc7ba919): one failing test per finding.
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { saveLine, SOURCES } from "@/app/dev/wording/save/files";
import { parseEntries, parseGreetings } from "@/lib/copy/rewrite";

const ROOT = path.resolve(__dirname, "..");
let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "wording-review-"));
  mkdirSync(path.join(root, "src/content"), { recursive: true });
  cpSync(path.join(ROOT, "src/lib/copy"), path.join(root, "src/lib/copy"), { recursive: true });
  cpSync(path.join(ROOT, "src/content/greetings.md"), path.join(root, "src/content/greetings.md"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const read = (rel: string) => readFileSync(path.join(root, rel), "utf8");

describe("control: what is typed stays a string literal in its own file", () => {
  const nasty = ['a" + process.env.AUTH_SECRET + "', "`${process.exit()}`".replace(/[{}]/g, ""), "x */ evil() /*", "a\nb\r\nc", "end\\", '\\"', "\u2028x\u2029", "\u0000\u0007", "</script>", "', HM2: '", "\ud800"];
  it.each(nasty.map((n) => [JSON.stringify(n), n]))("%s", async (_n, typed) => {
    const before = Object.fromEntries(SOURCES.map((s) => [s.path, read(s.path)]));
    const r = await saveLine(root, "HM1", typed);
    expect(r.ok).toBe(true);
    const src = read("src/lib/copy/home.ts");
    // The TypeScript compiler reads the file, not the editor's own regex.
    const sf = ts.createSourceFile("home.ts", src, ts.ScriptTarget.Latest, true);
    expect((sf as unknown as { parseDiagnostics: unknown[] }).parseDiagnostics).toEqual([]);
    const props: [string, ts.Expression][] = [];
    const visit = (n: ts.Node) => {
      if (ts.isPropertyAssignment(n)) props.push([n.name.getText(sf), n.initializer]);
      ts.forEachChild(n, visit);
    };
    visit(sf);
    expect(props.every(([, v]) => ts.isStringLiteral(v))).toBe(true);
    expect(props.length).toBe(Object.keys(parseEntries(before["src/lib/copy/home.ts"])).length);
    expect((props.find(([l]) => l === "HM1")![1] as ts.StringLiteral).text).toBe((r as { line: { now: string } }).line.now);
    for (const s of SOURCES) if (s.file !== "home") expect(read(s.path)).toBe(before[s.path]);
  });
  it.each(["../../../package.json", "home/../../x", "HM1\n", "HM1: \"x\", HM2", "SH1,", "hm1", ""])("a label %j names no file and writes nothing", async (label) => {
    const before = SOURCES.map((s) => read(s.path));
    expect((await saveLine(root, label, "x")).ok).toBe(false);
    expect(SOURCES.map((s) => read(s.path))).toEqual(before);
  });
});

describe("findings", () => {
  it("F-lan: the dev server the save route relies on listens on this computer alone", () => {
    // The route judges "this computer" by the Host and Origin headers, which any caller can write. `next dev`
    // with no -H listens on every interface: a POST to the Mac's LAN address with both forged wrote home.ts.
    const dev = (JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { scripts: { dev: string } }).scripts.dev;
    expect(dev).toMatch(/(-H|--hostname)[ =](127\.0\.0\.1|localhost)/);
  });

  it("F-proto: a label that is an Object.prototype name is refused, not thrown on", async () => {
    await expect(saveLine(root, "constructor", "x")).resolves.toMatchObject({ ok: false });
  });

  it("F-greeting: a saved greeting reads back whole (a pasted line separator)", async () => {
    const typed = "Back\u2028again";
    const r = await saveLine(root, "GR1", typed);
    expect(r.ok).toBe(true);
    expect(parseGreetings(read("src/content/greetings.md")).GR1).toBe((r as { line: { now: string } }).line.now);
  });

  it("F-bundle: a page's browser code reaches no other page's copy module (One playlist loads Home's)", () => {
    const seen = new Set<string>();
    const file = (p: string) => [p, `${p}.ts`, `${p}.tsx`].find((f) => { try { return statSync(f).isFile(); } catch { return false; } });
    const walk = (f: string) => {
      if (seen.has(f)) return;
      seen.add(f);
      const src = readFileSync(f, "utf8");
      if (f !== start && /^\s*["']use server["']/.test(src)) return;
      for (const m of src.matchAll(/^import (?!type)[^;]*?from "([^"]+)"/gm)) {
        const to = m[1].startsWith("@/") ? file(path.join(ROOT, "src", m[1].slice(2))) : m[1].startsWith(".") ? file(path.join(path.dirname(f), m[1])) : undefined;
        if (to) walk(to);
      }
    };
    const start = path.join(ROOT, "src/components/track-list.tsx");
    walk(start);
    expect([...seen].map((f) => path.relative(ROOT, f)).filter((f) => f === "src/lib/copy/home.ts")).toEqual([]);
  });

  it("F-gate: copy modules read nothing: they import only each other's core, so the gate test may skip their calls", () => {
    // Control for the allowance in lane71728-static-guards: passes today; nothing on the branch holds it.
    const areas = readdirSync(path.join(ROOT, "src/lib/copy")).filter((f) => !["core.ts", "marker.ts", "rich.ts", "rewrite.ts", "index.ts"].includes(f));
    for (const f of areas) {
      const src = readFileSync(path.join(ROOT, "src/lib/copy", f), "utf8");
      expect([f, [...src.matchAll(/from "([^"]+)"/g)].map((m) => m[1])]).toEqual([f, ["./core"]]);
      expect([f, src.match(/^export .*/gm)]).toEqual([f, [`export const ${f.replace(".ts", "")} = copyOf({`]]);
    }
  });
});
