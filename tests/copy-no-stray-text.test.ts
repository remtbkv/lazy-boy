// Text a person reads is written in src/lib/copy/, where /dev/wording can edit it (lane 72762). This
// fails on a string that renders as text anywhere else in src/app or src/components.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..");

// Whole folders and files whose text is not the editor's, and why.
const EXEMPT: [prefix: string, why: string][] = [
  ["src/app/(app)/usage/", "Rem's own instrument page"],
  ["src/app/(app)/friends/", "rebuilt on ui/72740-friends with a copy module of its own (FR labels): drop this line when it is registered"],
  ["src/app/api/", "answers code reads, not people"],
  ["src/app/kbtest/", "dev-only keyboard fixture"],
  ["src/app/dev/", "the wording editor itself"],
];
// Single strings that stay in code.
const ALLOWED = new Set([
  // The top nav's three tabs (Rem, Dec 24, 2026).
  "src/app/(app)/chrome.tsx: Home",
  "src/app/(app)/chrome.tsx: Playlists",
  "src/app/(app)/chrome.tsx: Friends",
]);

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });

const LETTER = /\p{L}/u;
// An address shown as itself: its link has to say the same, so it is not wording.
const ADDRESS = /^(\/[\w/]+|[\w.+-]+@[\w.-]+|[\w-]+(\.[\w-]+)+(\/[\w./-]*)?)$/;
// A copy module's label handed on to be looked up, and the sort directions kept by column.
const CODE_WORD = /^([A-Z]+\d+|asc|desc)$/;
const isText = (s: string) => LETTER.test(s.replace(/&\w+;/g, "")) && !ADDRESS.test(s.trim()) && !CODE_WORD.test(s);

// Attributes and properties whose value a person reads or hears.
const TEXT_ATTR = /^(aria-(label|description|roledescription|valuetext|placeholder)|title|alt|placeholder|text|heading|message|caption|what|blurb|hint|note|\w*[lL]abel)$/;
const TEXT_PROP = /^(title|description|label|text|heading|message|caption|blurb|hint|note|error|name|short_name|placeholder)$/;
// Calls that show their strings.
const SHOWS = /^(toast(\.\w+)?|sonner(\.\w+)?|alert|confirm|window\.(alert|confirm)|set\w*(Error|Note|Message|Notice|Status))$/;
// A sentence or a capitalized phrase, wherever it sits.
const SENTENCE = /^[“"'(]?\p{Lu}[\p{L}’'&]*[ …].*\p{L}|\p{L}{2,}.* .*\p{L}{2,}[.?!…]$/u;
// Where a sentence is for a log, the DOM or the browser, not a person.
const CODE_CALL = /^(console\.\w+|cn|cva|clsx|fetch|require|RegExp|\w*\.(test|match|split|join|includes|startsWith|querySelector(All)?|closest|matchMedia|setProperty|getItem|setItem|mark))$/;
const CODE_ATTR = /^(className|\w*ClassName|style|d|src|href|sizes|key|data-.*|tipClassName|dangerouslySetInnerHTML)$/;

/** The strings of one file that render as text, as "line: text". */
export function strayText(rel: string, src: string): { line: number; text: string }[] {
  const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, true, rel.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: { line: number; text: string }[] = [];
  const add = (n: ts.Node, text: string) => out.push({ line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, text });

  /** Does the value of `n` reach a place a person reads? */
  const shown = (n: ts.Node, text: string): boolean => {
    for (let c: ts.Node = n, p = n.parent; p; c = p, p = p.parent) {
      if (ts.isImportDeclaration(p) || ts.isExportDeclaration(p) || ts.isTypeNode(p) || ts.isExpressionStatement(p)) return false;
      // A comparison, an index or a condition reads the string; it does not show it.
      if (ts.isBinaryExpression(p) && /^([!=]==?|in|instanceof|[<>]=?)$/.test(p.operatorToken.getText(sf))) return false;
      if (ts.isElementAccessExpression(p) && p.argumentExpression === c) return false;
      if ((ts.isConditionalExpression(p) || ts.isIfStatement(p)) && (ts.isIfStatement(p) ? p.expression : p.condition) === c) return false;
      // The keys of a list mapped over in place, `(["songs", "artists"] as const).map(...)`: one lowercase
      // word there is a key. Anything longer or capitalized is still text.
      if (ts.isAsExpression(p) && ts.isArrayLiteralExpression(p.expression) && /^[a-z]+$/.test(text)) return false;
      if (ts.isCaseClause(p) || (ts.isPropertyAssignment(p) && p.name === c)) return false;
      if (ts.isJsxAttribute(p)) {
        const name = p.name.getText(sf);
        return CODE_ATTR.test(name) ? false : TEXT_ATTR.test(name) || SENTENCE.test(text);
      }
      if (ts.isJsxExpression(p) && (ts.isJsxElement(p.parent) || ts.isJsxFragment(p.parent))) return true;
      if (ts.isCallExpression(p) && p.arguments.includes(c as ts.Expression)) {
        const f = p.expression.getText(sf);
        if (SHOWS.test(f)) return true;
        return CODE_CALL.test(f) ? false : SENTENCE.test(text);
      }
      if (ts.isNewExpression(p)) return p.expression.getText(sf) === "ShownError";
      if (ts.isPropertyAssignment(p) && TEXT_PROP.test(p.name.getText(sf))) return true;
      if (ts.isStatement(p) || ts.isFunctionLike(p)) return SENTENCE.test(text);
    }
    return SENTENCE.test(text);
  };

  const visit = (n: ts.Node) => {
    if (ts.isJsxText(n)) {
      const t = n.text.replace(/\s+/g, " ").trim();
      if (isText(t)) add(n, t);
    } else if (ts.isStringLiteralLike(n)) {
      if (isText(n.text) && shown(n, n.text)) add(n, n.text);
    } else if (ts.isTemplateExpression(n)) {
      const t = [n.head.text, ...n.templateSpans.map((s) => s.literal.text)].join("{}");
      if (isText(t) && shown(n, t.replace(/\{\}/g, "Xx"))) add(n, t);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

describe("no text outside the copy modules", () => {
  it("src/app and src/components hold none", () => {
    const files = [...walk(path.join(ROOT, "src/app")), ...walk(path.join(ROOT, "src/components"))]
      .map((p) => path.relative(ROOT, p))
      .filter((rel) => /\.tsx?$/.test(rel) && !EXEMPT.some(([prefix]) => rel.startsWith(prefix)));
    expect(files.length).toBeGreaterThan(50);
    const stray = files.flatMap((rel) =>
      strayText(rel, readFileSync(path.join(ROOT, rel), "utf8"))
        .filter((s) => !ALLOWED.has(`${rel}: ${s.text}`))
        .map((s) => `${rel}:${s.line} ${s.text}`),
    );
    expect(stray, "put each in its area's module under src/lib/copy/ and read it by label").toEqual([]);
  });

  // The scan itself: what it must catch, and what it must leave alone.
  const found = (body: string) => strayText("x.tsx", body).map((s) => s.text);
  it.each([
    ["JSX text", `const A = () => <p>Hello</p>;`],
    ["one lowercase word", `const A = () => <span>{n} plays</span>;`],
    ["a JSX expression", `const A = () => <p>{on ? "yes" : null}</p>;`],
    ["a template in JSX", "const A = () => <p>{`${n} songs`}</p>;"],
    ["an attribute", `const A = () => <button aria-label="Close" />;`],
    ["a conditional attribute", `const A = () => <button title={x ? "Open" : t} />;`],
    ["a component's label prop", `const A = () => <Item label="Share" />;`],
    ["a toast", `toast.error("nope");`],
    ["a toast's second message", "toast.loading(`Starting ${t}`, id);"],
    ["a set error", `setError("nope");`],
    ["an action's error", `const f = () => ({ ok: false, error: "nope" });`],
    ["a ShownError", `throw new ShownError("nope");`],
    ["a table of labels", `const T = [{ key: "a", label: "Name" }];`],
    ["page metadata", `export const metadata = { title: "Terms" };`],
    ["a sentence in a constant", `const LINE = "Nothing is playing.";`],
    ["a returned sentence", `function f() { return "Spotify said no"; }`],
    ["a label in a mapped list", `const A = () => <p>{([["a", "Base"], ["b", "by you"]] as const).map(f)}</p>;`],
    ["a sentence passed to a helper", `run(fn, "Added to queue");`],
  ])("catches %s", (_what, body) => expect(found(body).length).toBeGreaterThan(0));
  it.each([
    ["classes", `const A = () => <p className="flex min-w-0 items-center">{x}</p>;`],
    ["keys and ids", `const A = () => <p key="Row one" id="main" data-x="Some thing">{x}</p>;`],
    ["a comparison", `const A = () => <p>{mode === "songs" ? x : y}</p>;`],
    ["a log", `console.error("[auth] It could not be read");`],
    ["a thrown error for the log", `throw new Error("Not a uid at all");`],
    ["an address", `const A = () => <a href="mailto:a@b.co">a@b.co</a>;`],
    ["a mapped list's keys", `const A = () => <p>{(["songs", "artists"] as const).map(f)}</p>;`],
    ["marks and numbers", `const A = () => <p>·&nbsp;×{n} — #</p>;`],
    ["a lookup", `const A = () => <p title={home("HM1")}>{home("HM2", { n })}</p>;`],
  ])("leaves %s", (_what, body) => expect(found(body)).toEqual([]));
});
