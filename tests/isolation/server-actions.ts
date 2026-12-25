// Every server action in the source, for the censuses that hold each one to a list (tab-user.test.ts,
// entry-points.test.ts, authz-doc.ts, lane71728-static-guards.test.ts). Read with the TypeScript parser as
// Next reads it: "use server" counts among the directives that open a file, whatever comments or other
// directives stand above it, and among those that open a function's body, in any file under src.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

/** The tree the censuses read: this one, or the copy with a planted file that review-72787-page-owner.test.ts names. */
export const ROOT = process.env.CENSUS_ROOT ?? path.resolve(__dirname, "../..");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

/** Every script file under src, from the repo's root. */
export function sourceFiles(): string[] {
  return walk(path.join(ROOT, "src"))
    .filter((f) => /\.[cm]?[jt]sx?$/.test(f))
    .map((f) => path.relative(ROOT, f));
}

const parse = (rel: string, text: string) => ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);

function opensWithUseServer(statements: readonly ts.Statement[]): boolean {
  for (const s of statements) {
    if (!ts.isExpressionStatement(s) || !ts.isStringLiteral(s.expression)) return false;
    if (s.expression.text === "use server") return true;
  }
  return false;
}

/** A file whose every export is an action. */
export function isActionModule(rel: string, text: string): boolean {
  return text.includes("use server") && opensWithUseServer(parse(rel, text).statements);
}

export const actionModules = (): string[] =>
  sourceFiles().filter((rel) => isActionModule(rel, readFileSync(path.join(ROOT, rel), "utf8")));

/** What a module exports: [name, the source of its value]. A name exported from a list has no source here,
 *  and `*` is a whole module passed on. */
export function exportsOf(rel: string, text: string): [string, string][] {
  const sf = parse(rel, text);
  const out: [string, string][] = [];
  for (const s of sf.statements) {
    const mods = ts.canHaveModifiers(s) ? (ts.getModifiers(s) ?? []) : [];
    const exported = mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (ts.isFunctionDeclaration(s) && exported) {
      const isDefault = mods.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
      out.push([isDefault ? "default" : (s.name?.text ?? "default"), s.body?.getText(sf) ?? ""]);
    }
    if (ts.isVariableStatement(s) && exported) {
      for (const d of s.declarationList.declarations) {
        const names = ts.isIdentifier(d.name) ? [d.name.text] : d.name.elements.map((e) => e.getText(sf));
        for (const n of names) out.push([n, d.initializer?.getText(sf) ?? ""]);
      }
    }
    if (ts.isExportAssignment(s)) out.push(["default", s.expression.getText(sf)]);
    if (ts.isExportDeclaration(s) && !s.isTypeOnly) {
      if (!s.exportClause) out.push(["*", ""]);
      else if (ts.isNamespaceExport(s.exportClause)) out.push([s.exportClause.name.text, ""]);
      else for (const e of s.exportClause.elements) if (!e.isTypeOnly) out.push([e.name.text, ""]);
    }
  }
  return out;
}

/** The functions in a file that open with "use server" themselves: [name, body]. */
export function inlineActions(rel: string, text: string): [string, string][] {
  if (!text.includes("use server")) return [];
  const sf = parse(rel, text);
  const out: [string, string][] = [];
  const nameOf = (n: ts.Node): string => {
    const own = (n as ts.FunctionLikeDeclaration).name;
    if (own) return own.getText(sf);
    const p = n.parent;
    return (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p)) && p.initializer === n ? p.name.getText(sf) : "anonymous";
  };
  const visit = (n: ts.Node): void => {
    const body = ts.isFunctionLike(n) ? (n as ts.FunctionLikeDeclaration).body : undefined;
    if (body && ts.isBlock(body) && opensWithUseServer(body.statements)) out.push([nameOf(n), body.getText(sf)]);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}
