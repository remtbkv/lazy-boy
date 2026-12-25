// Lane 71728, unit 3: three static guards that held production's multi-user line (origin/main
// 2bc26885), pinned on the merged line.
//   G1  scripts/invite.mjs is present and still offers --list, --approve, --revoke and --decline.
//   G2  the single-user owner path is gone: no src/lib/owner.ts or token-store-owner.ts, nothing
//       in src imports either, and src reads no SPOTIFY_OWNER_ID.
//   G3  every route handler and server action under src/app calls require*User() (directly, or a
//       local helper whose first call is one) before any other call: no store read, Spotify call
//       or token read can run for an unchecked caller. Calls allowed before the gate are on a
//       reviewed list (request-input readers and validation); handlers that take no user session
//       are exempt by name, as in tests/isolation/entry-points.test.ts.
// The TypeScript compiler API parses the source, so a comment naming a call does not count.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..");
const SRC = path.join(ROOT, "src");

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}
const SOURCES = walk(SRC)
  .filter((p) => /\.(ts|tsx|mjs|js)$/.test(p) && !p.endsWith(".d.ts"))
  .map((abs) => ({ rel: path.relative(ROOT, abs), text: readFileSync(abs, "utf8") }));

describe("G1: the invite script", () => {
  it("scripts/invite.mjs exists, exports main, and handles --list, --approve, --revoke and --decline", async () => {
    const file = path.join(ROOT, "scripts/invite.mjs");
    expect(existsSync(file)).toBe(true);
    const text = readFileSync(file, "utf8");
    for (const flag of ["--list", "--approve", "--revoke", "--decline"]) {
      expect(text, flag).toMatch(new RegExp(`["'\`]${flag}["'\`]`));
    }
    const mod = await import("../scripts/invite.mjs");
    expect(typeof mod.main).toBe("function");
  });
});

describe("G2: the single-user owner path is gone", () => {
  it("src/lib/owner.ts and src/lib/token-store-owner.ts do not exist", () => {
    expect(existsSync(path.join(SRC, "lib/owner.ts"))).toBe(false);
    expect(existsSync(path.join(SRC, "lib/token-store-owner.ts"))).toBe(false);
  });

  it("nothing in src imports either module", () => {
    const spec = /(?:from|import)\s*\(?\s*["']([^"']+)["']/g;
    const hits = SOURCES.flatMap(({ rel, text }) =>
      [...text.matchAll(spec)]
        .map((m) => m[1])
        .filter((s) => /(^|\/)(owner|token-store-owner)(\.ts)?$/.test(s))
        .map((s) => `${rel}: ${s}`),
    );
    expect(hits).toEqual([]);
  });

  it("src reads no SPOTIFY_OWNER_ID (sign-in binds the admin row a script wrote)", () => {
    const hits = SOURCES.filter(({ text }) => /\bSPOTIFY_OWNER_ID\b/.test(text.replace(/\/\/.*$/gm, ""))).map((s) => s.rel);
    expect(hits).toEqual([]);
  });
});

// ---- G3 ----

const APP = path.join(SRC, "app");
const ENTRY_FILES = walk(APP)
  .map((p) => path.relative(ROOT, p))
  .filter((rel) => {
    if (path.basename(rel) === "route.ts") return true;
    return /\.(ts|tsx)$/.test(rel) && /^\s*["']use server["']/.test(readFileSync(path.join(ROOT, rel), "utf8"));
  })
  .sort();

/** Route files that take no user session, each with the check it runs instead (entry-points.test.ts). */
const EXEMPT_ROUTES: Record<string, string> = {
  "src/app/api/build/route.ts": "build id, no auth and no store by design",
  "src/app/api/auth/[...nextauth]/route.ts": "Auth.js; each action it dispatches has its own AUTHZ registry row",
  "src/app/api/join/route.ts": "the request form's POST: public, bounded in SQL, shut under SIGNUPS=owner",
  "src/app/api/join/link/route.ts": "the join link: a token whose hash opens one approved invite",
  "src/app/api/cron/daily/route.ts": "cron secret",
  "src/app/api/cron/health/route.ts": "cron secret",
  "src/app/api/cron/probe/route.ts": "cron secret (CRON_SECRET only)",
  "src/app/api/cron/store-bench/route.ts": "cron secret",
  "src/app/api/cron/sync/route.ts": "cron secret",
  "src/app/api/cron/lease/route.ts": "the tick lease: leaseAuthorized (TICK_SECRET, never a cron secret) first (lane 71797)",
  "src/app/api/cron/usage-check/route.ts": "cron secret",
  "src/app/api/admin/requests/route.ts": "the approver's list: approverRefusal (APPROVER_SECRET) first, request rows only (lane 71775)",
  "src/app/api/admin/requests/[id]/route.ts": "the approver's move: approverRefusal (APPROVER_SECRET) first (lane 71775)",
};

/** Server actions gated another way, each with the gate it uses. */
const EXEMPT_ACTIONS: Record<string, string> = {
  "src/app/(app)/actions.ts: login": "starts Auth.js's sign-in; reads no store",
  "src/app/(app)/actions.ts: logout": "gateFromSession(await auth()); logOutFrom refuses a gate that is not allowed",
  "src/app/(app)/actions.ts: disconnectAction": "gateFromSession(await auth()), returns before any other call unless allowed",
};

/** Calls that may run before the gate: reading the request's own input and validating it. */
const BEFORE_GATE_OK = new Set<string>([
  // The clock: no store, session or Spotify read. saveQueueAction takes Save queue's deadline at
  // its entry, so the gate's own time counts against Vercel's 300 s (lane 72736, review 72735).
  "Date.now",
]);

const GATE = /^require(Page|Route|Action|Tab|RouteTab)?User$/;

type Fn = { name: string; body: ts.Node };

function exportedFunctions(sf: ts.SourceFile): Fn[] {
  const out: Fn[] = [];
  for (const s of sf.statements) {
    const exported = ts.canHaveModifiers(s) && ts.getModifiers(s)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (!exported) continue;
    if (ts.isFunctionDeclaration(s) && s.name && s.body) out.push({ name: s.name.text, body: s.body });
    if (ts.isVariableStatement(s)) {
      for (const d of s.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))) {
          out.push({ name: d.name.text, body: d.initializer.body });
        }
      }
    }
  }
  return out;
}

function localFunctions(sf: ts.SourceFile): Map<string, ts.Node> {
  const out = new Map<string, ts.Node>();
  for (const s of sf.statements) {
    if (ts.isFunctionDeclaration(s) && s.name && s.body) out.set(s.name.text, s.body);
  }
  return out;
}

/** Every call in a body, in source order. */
function callsIn(node: ts.Node): ts.CallExpression[] {
  const out: ts.CallExpression[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) out.push(n);
    n.forEachChild(visit);
  };
  node.forEachChild(visit);
  return out.sort((a, b) => a.getStart() - b.getStart());
}

const callee = (c: ts.CallExpression, sf: ts.SourceFile) => c.expression.getText(sf).replace(/\s+/g, "");

/** Is this call the gate: require*User(), or a local helper whose first call is the gate? */
function isGate(c: ts.CallExpression, sf: ts.SourceFile, locals: Map<string, ts.Node>, seen = new Set<string>()): boolean {
  const name = callee(c, sf);
  if (GATE.test(name)) return true;
  const body = locals.get(name);
  if (!body || seen.has(name)) return false;
  seen.add(name);
  const first = callsIn(body)[0];
  return !!first && isGate(first, sf, locals, seen);
}

/** The calls that run before the gate: every call that starts before it, except one whose
 *  arguments evaluate the gate first (`f(await requireActionUser())`). A call that wraps the gate
 *  in a callback (`withLock(async () => { await requireActionUser(); ... })`) runs first, so it counts. */
function beforeGate(calls: ts.CallExpression[], gate: ts.CallExpression, sf: ts.SourceFile): string[] {
  const inCallbackOf = (c: ts.CallExpression) => {
    for (let n: ts.Node = gate.parent; n && n !== c; n = n.parent) {
      if (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) return true;
    }
    return false;
  };
  return calls
    .filter((c) => c !== gate && c.getStart() < gate.getStart())
    .filter((c) => c.getEnd() <= gate.getStart() || inCallbackOf(c))
    .map((c) => callee(c, sf));
}

/** The one name a copy module exports, when the module is nothing but its strings: an import of
 *  copyOf from ./core, then `export const <file> = copyOf({ LABEL: "text", ... })`. Null for a module
 *  that holds anything else, a session read say, whose calls then count like any other's. */
function copyExport(file: string, text: string): string | null {
  const sf = ts.createSourceFile(`${file}.ts`, text, ts.ScriptTarget.Latest, true);
  const [imp, exp, ...more] = sf.statements;
  if (more.length || !imp || !exp || !ts.isImportDeclaration(imp) || !ts.isVariableStatement(exp)) return null;
  if (imp.getText(sf) !== 'import { copyOf } from "./core";') return null;
  const [d, ...others] = exp.declarationList.declarations;
  const call = d.initializer;
  if (others.length || d.name.getText(sf) !== file || !call || !ts.isCallExpression(call) || call.expression.getText(sf) !== "copyOf") return null;
  const [strings, ...args] = call.arguments;
  if (args.length || !strings || !ts.isObjectLiteralExpression(strings)) return null;
  return strings.properties.every((p) => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && ts.isStringLiteral(p.initializer)) ? file : null;
}
const readCopy = (file: string): string => {
  const p = path.join(SRC, "lib/copy", `${file}.ts`);
  return existsSync(p) ? readFileSync(p, "utf8") : "";
};

/** The copy functions a file imports from src/lib/copy: each looks a line of text up by its label and
 *  reads nothing else, so a refusal may name its text before the gate (lane 72762). */
function copyNames(sf: ts.SourceFile, read = readCopy): Set<string> {
  const out = new Set<string>();
  for (const s of sf.statements) {
    if (!ts.isImportDeclaration(s)) continue;
    const file = /^@\/lib\/copy\/([\w-]+)$/.exec((s.moduleSpecifier as ts.StringLiteral).text)?.[1];
    const copy = file && copyExport(file, read(file));
    const named = s.importClause?.namedBindings;
    if (!copy || !named || !ts.isNamedImports(named)) continue;
    for (const e of named.elements) if ((e.propertyName ?? e.name).text === copy) out.add(e.name.text);
  }
  return out;
}

/** For each gated entry: the calls that run before its gate, or "NO GATE". */
function gateOrder(): Record<string, string[] | "NO GATE"> {
  const out: Record<string, string[] | "NO GATE"> = {};
  for (const rel of ENTRY_FILES) {
    if (rel in EXEMPT_ROUTES) continue;
    const text = readFileSync(path.join(ROOT, rel), "utf8");
    const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
    const locals = localFunctions(sf);
    for (const fn of exportedFunctions(sf)) {
      const id = `${rel}: ${fn.name}`;
      if (id in EXEMPT_ACTIONS) continue;
      const calls = callsIn(fn.body);
      const gate = calls.find((c) => isGate(c, sf, locals));
      if (!gate) {
        out[id] = "NO GATE";
        continue;
      }
      const copy = copyNames(sf);
      out[id] = beforeGate(calls, gate, sf).filter((c) => !copy.has(c));
    }
  }
  return out;
}

describe("G3: every route handler and server action gates before its first store read", () => {
  it("finds the entry files (a census that found nothing would pass vacuously)", () => {
    expect(ENTRY_FILES.length).toBeGreaterThan(15);
    expect(ENTRY_FILES).toContain("src/app/(app)/actions.ts");
    expect(ENTRY_FILES).toContain("src/app/(app)/history-actions.ts");
  });

  it("every exempt route and action still exists", () => {
    expect(Object.keys(EXEMPT_ROUTES).filter((f) => !ENTRY_FILES.includes(f))).toEqual([]);
    const all = new Set(
      ENTRY_FILES.flatMap((rel) => {
        const sf = ts.createSourceFile(rel, readFileSync(path.join(ROOT, rel), "utf8"), ts.ScriptTarget.Latest, true);
        return exportedFunctions(sf).map((f) => `${rel}: ${f.name}`);
      }),
    );
    expect(Object.keys(EXEMPT_ACTIONS).filter((a) => !all.has(a))).toEqual([]);
  });

  it("each gated entry calls require*User() before any other call but reading its own input", () => {
    const order = gateOrder();
    expect(Object.keys(order).length).toBeGreaterThan(20);
    const bad = Object.fromEntries(
      Object.entries(order)
        .map(([id, before]) => [id, before === "NO GATE" ? before : before.filter((c) => !BEFORE_GATE_OK.has(c))] as const)
        .filter(([, v]) => v === "NO GATE" || v.length > 0),
    );
    expect(bad).toEqual({});
  });

  it("a call into a copy module is let by before the gate only when the module is strings alone", () => {
    const area = 'import { copyOf } from "./core";\n\nexport const home = copyOf({\n  // The dock.\n  HM1: "Go on",\n});\n';
    const at = (text: string, imports = "home") => {
      const sf = ts.createSourceFile("a.ts", `import { ${imports} } from "@/lib/copy/home";`, ts.ScriptTarget.Latest, true);
      return [...copyNames(sf, () => text)];
    };
    expect(at(area)).toEqual(["home"]);
    expect(at(area, "home as copy")).toEqual(["copy"]);
    // A session read beside the strings, inside them, or in place of them.
    expect(at(`${area}export const who = () => auth();\n`, "home, who")).toEqual([]);
    expect(at(`import { auth } from "@/lib/auth";\n${area}`)).toEqual([]);
    expect(at(area.replace('"Go on"', "await auth()"))).toEqual([]);
    expect(at(`${area}export { auth } from "@/lib/auth";\n`, "auth")).toEqual([]);
    expect(at("", "auth")).toEqual([]);
    // Every area is one today, and what they are made with reads nothing either.
    const areas = readdirSync(path.join(SRC, "lib/copy")).map((f) => f.replace(".ts", "")).filter((f) => !["core", "marker", "rich", "rewrite", "index"].includes(f));
    expect(areas.length).toBeGreaterThan(5);
    expect(areas.filter((f) => copyExport(f, readCopy(f)) !== f)).toEqual([]);
    const imports = (f: string) => [...readCopy(f).matchAll(/(?:from|import\()\s*"([^"]+)"/g)].map((m) => m[1]);
    expect([imports("core"), imports("marker")]).toEqual([["./marker"], []]);
  });

  it("the check catches a planted read before the gate, and a missing gate", () => {
    const planted = `"use server";
import { forUser } from "@/lib/db";
import { requireActionUser } from "@/lib/require-user";
async function gated() { const u = await requireActionUser(); return u; }
export async function early(uid: string) { const s = await forUser(uid).getDockData(); const u = await requireActionUser(); return [s, u]; }
export async function none(uid: string) { return forUser(uid).getDockData(); }
export async function viaHelper() { const u = await gated(); return u; }
export async function wrapped(uid: string) { return withLock(forUser(uid), async () => { const u = await requireActionUser(); return u; }); }
export async function asArg() { return check(await requireActionUser()); }
export async function ok() { const u = await requireActionUser(); return u; }`;
    const sf = ts.createSourceFile("planted.ts", planted, ts.ScriptTarget.Latest, true);
    const locals = localFunctions(sf);
    const verdict = Object.fromEntries(
      exportedFunctions(sf).map((fn) => {
        const calls = callsIn(fn.body);
        const gate = calls.find((c) => isGate(c, sf, locals));
        return [fn.name, gate ? beforeGate(calls, gate, sf) : "NO GATE"];
      }),
    );
    expect(verdict).toEqual({
      early: ["forUser(uid).getDockData", "forUser"],
      none: "NO GATE",
      viaHelper: [],
      wrapped: ["withLock", "forUser"],
      asArg: [],
      ok: [],
    });
  });
});
