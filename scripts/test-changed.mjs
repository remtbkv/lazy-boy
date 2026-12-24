#!/usr/bin/env node
// `npm run test:changed`: the part of `npm test` that a change since main can affect, for the loop
// while working. `npm test` stays the gate before a merge; this narrows it, never replaces it.
//
// Changed files: `git diff --name-only $(git merge-base <base> HEAD)` (committed, staged and
// unstaged) plus untracked files. A vitest file runs when any of these holds:
//   1. it is changed, or a changed file is in its static import graph (import/export from,
//      import(), require(), vi.mock()), resolved with vitest.config.ts's aliases;
//   2. its text names a changed file (the path, the path without `src/`, the basename, or the
//      quoted "dir", "base" pair a path.join spells), for the tests that read source as text or
//      spawn a script;
//   3. it walks directories (readdirSync, globSync, ...) and some non-test file changed.
// A change to the harness itself (package.json, the lockfile, vitest.config.ts, a tsconfig,
// tests/setup.ts, tests/stubs/) runs every vitest file. The tests typecheck always runs (it is
// incremental), and each node:test / script / python suite of `npm test` runs when a file it
// imports or a directory it covers changed.
//
// usage: node scripts/test-changed.mjs [--base <ref>] [--list] [-- <extra vitest args>]
//   --list   print the selection and run nothing
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// vitest.config.ts's resolve.alias, in its order.
const ALIASES = [
  [/^server-only$/, "tests/stubs/empty.ts"],
  [/^next\/cache$/, "tests/stubs/next-cache.ts"],
  [/^@libsql\/client$/, "tests/stubs/libsql-client.mjs"],
];
const EXTS = [".ts", ".tsx", ".mts", ".mjs", ".js", ".cjs", ".jsx"];
const SCAN_DIRS = ["src", "tests", "scripts", "ops"];
const SCAN_EXT = /\.(ts|tsx|mts|mjs|js|cjs|jsx)$/;
const FORCE_ALL = [
  /^package(-lock)?\.json$/,
  /^vitest\.config\.[cm]?[jt]s$/,
  /^tsconfig[^/]*\.json$/,
  /^tests\/setup\.ts$/,
  /^tests\/stubs\//,
];
const WALKS = /readdirSync|globSync|readdir\(|fs\.glob|opendirSync|walk\(/;
// Basenames too common to name a file by themselves; for these the parent directory must come too.
const GENERIC = new Set([
  "route.ts", "page.tsx", "layout.tsx", "index.ts", "types.ts", "actions.ts", "client.ts",
  "README.md", "loading.tsx", "error.tsx", "not-found.tsx", "utils.ts", "config.ts",
]);
const isVitestFile = (rel) => rel.startsWith("tests/") && rel.endsWith(".test.ts");

// npm test's suites after tsc and vitest: each runs when a file its entry imports, or a path under
// one of its prefixes, changed.
export const TAIL = [
  { cmd: ["node", "--test", "src/lib/store-diff.test.ts"], entry: "src/lib/store-diff.test.ts", prefixes: [] },
  { cmd: ["node", "scripts/test-build-skew.mjs"], entry: "scripts/test-build-skew.mjs", prefixes: [] },
  {
    cmd: ["node", "--import", "./tests/stubs/turso-args-preload.mjs", "scripts/test-ledger.mjs"],
    entry: "scripts/test-ledger.mjs",
    prefixes: ["tests/stubs/turso-args-preload.mjs"],
  },
  { cmd: ["node", "scripts/test-playlist-sync.mjs"], entry: "scripts/test-playlist-sync.mjs", prefixes: [] },
  { cmd: ["node", "--test", "ops/zenbook-meter/meter-proxy.test.mjs"], entry: "ops/zenbook-meter/meter-proxy.test.mjs", prefixes: ["ops/zenbook-meter/"] },
  { cmd: ["node", "--test", "ops/zenbook-meter/meter-proxy-70212.test.mjs"], entry: "ops/zenbook-meter/meter-proxy-70212.test.mjs", prefixes: ["ops/zenbook-meter/"] },
  { cmd: ["node", "--test", "ops/zenbook-meter/meter-proxy-70690.test.mjs"], entry: "ops/zenbook-meter/meter-proxy-70690.test.mjs", prefixes: ["ops/zenbook-meter/"] },
  { cmd: ["node", "--test", "ops/zenbook-meter/meter-proxy-72738.test.mjs"], entry: "ops/zenbook-meter/meter-proxy-72738.test.mjs", prefixes: ["ops/zenbook-meter/"] },
  { cmd: ["node", "--test", "ops/zenbook-meter/meter-proxy-72747.test.mjs"], entry: "ops/zenbook-meter/meter-proxy-72747.test.mjs", prefixes: ["ops/zenbook-meter/"] },
  {
    cmd: ["python3", "-m", "unittest", "discover", "-s", "ops/zenbook-backup", "-p", "test_*.py"],
    entry: null,
    prefixes: ["ops/zenbook-backup/"],
  },
  { cmd: ["python3", "-m", "unittest", "discover", "-s", "ops/zenbook-meter"], entry: null, prefixes: ["ops/zenbook-meter/"] },
];

function walk(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name === "node_modules" || e.name === "dist" || e.name.startsWith(".")) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (SCAN_EXT.test(e.name)) out.push(p);
  }
  return out;
}

const SPEC_RE = [
  /\bfrom\s*["']([^"']+)["']/g,
  /\bimport\s*["']([^"']+)["']/g,
  /\bimport\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
  /\brequire\(\s*["']([^"']+)["']\s*\)/g,
  /\bvi\.(?:mock|doMock|unmock|importActual|importMock)\(\s*["']([^"']+)["']/g,
];

function resolveFile(base) {
  if (fs.existsSync(base) && fs.statSync(base).isFile()) return base;
  for (const ext of EXTS) if (fs.existsSync(base + ext)) return base + ext;
  // TypeScript's ".js" written for a ".ts" source
  const noJs = base.replace(/\.(m?js)$/, "");
  if (noJs !== base) for (const ext of [".ts", ".tsx", ".mts"]) if (fs.existsSync(noJs + ext)) return noJs + ext;
  for (const ext of EXTS) {
    const idx = path.join(base, "index" + ext);
    if (fs.existsSync(idx)) return idx;
  }
  return null;
}

export function resolveSpec(spec, fromFile, root = ROOT) {
  for (const [re, target] of ALIASES) if (re.test(spec)) return path.join(root, target);
  if (spec.startsWith("@/")) return resolveFile(path.join(root, "src", spec.slice(2)));
  if (spec.startsWith(".")) return resolveFile(path.resolve(path.dirname(fromFile), spec));
  return null; // a package
}

/** Repo-relative file -> the repo-relative files it imports. */
export function importGraph(root = ROOT) {
  const graph = new Map();
  for (const d of SCAN_DIRS) {
    for (const abs of walk(path.join(root, d))) {
      const text = fs.readFileSync(abs, "utf8");
      const deps = new Set();
      for (const re of SPEC_RE) {
        re.lastIndex = 0;
        for (let m; (m = re.exec(text)); ) {
          const r = resolveSpec(m[1], abs, root);
          if (r) deps.add(path.relative(root, r));
        }
      }
      graph.set(path.relative(root, abs), deps);
    }
  }
  return graph;
}

function closure(file, graph, memo) {
  if (memo.has(file)) return memo.get(file);
  const seen = new Set([file]);
  memo.set(file, seen); // a cycle sees the partial set; the walk below completes it
  const stack = [file];
  while (stack.length) {
    for (const d of graph.get(stack.pop()) ?? []) {
      if (!seen.has(d)) {
        seen.add(d);
        stack.push(d);
      }
    }
  }
  return seen;
}

function needles(rel) {
  const base = path.basename(rel);
  const parent = path.basename(path.dirname(rel));
  const out = [rel, `${parent}/${base}`, `"${parent}", "${base}"`];
  if (rel.startsWith("src/")) out.push(rel.slice(4));
  if (!GENERIC.has(base)) out.push(base);
  return out;
}

/**
 * The selection for a list of repo-relative changed paths.
 * Returns { all, vitest: [{ file, why }], tail: [TAIL entries] }.
 */
export function selectTests(changed, root = ROOT) {
  const graph = importGraph(root);
  const all = changed.some((c) => FORCE_ALL.some((re) => re.test(c)));
  const testFiles = [...graph.keys()].filter(isVitestFile).sort();
  const memo = new Map();
  const changedSet = new Set(changed);
  const nonTest = changed.filter((c) => !isVitestFile(c));
  const needleList = nonTest.flatMap((c) => needles(c).map((n) => [n, c]));
  const vitest = [];
  for (const t of testFiles) {
    if (all) {
      vitest.push({ file: t, why: "harness changed" });
      continue;
    }
    if (changedSet.has(t)) {
      vitest.push({ file: t, why: "changed" });
      continue;
    }
    const deps = closure(t, graph, memo);
    const hit = changed.find((c) => deps.has(c));
    if (hit) {
      vitest.push({ file: t, why: `imports ${hit}` });
      continue;
    }
    if (!nonTest.length) continue;
    const text = fs.readFileSync(path.join(root, t), "utf8");
    const named = needleList.find(([n]) => text.includes(n));
    if (named) {
      vitest.push({ file: t, why: `names ${named[1]}` });
      continue;
    }
    if (WALKS.test(text)) vitest.push({ file: t, why: "walks directories" });
  }
  const tail = TAIL.filter((s) => {
    if (all) return true;
    const deps = s.entry ? closure(s.entry, graph, memo) : new Set();
    return changed.some((c) => deps.has(c) || s.prefixes.some((p) => c.startsWith(p)));
  });
  return { all, vitest, tail };
}

function git(args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
}

export function changedSince(base) {
  const mb = git(["merge-base", base, "HEAD"])[0];
  const files = new Set([...git(["diff", "--name-only", mb]), ...git(["ls-files", "--others", "--exclude-standard"])]);
  return { mergeBase: mb, files: [...files].sort() };
}

function run(cmd, env = {}, shown = cmd.join(" ")) {
  console.log(`\n$ ${shown}`);
  const r = spawnSync(cmd[0], cmd.slice(1), { cwd: ROOT, stdio: "inherit", env: { ...process.env, ...env } });
  return r.status === 0;
}

function main(argv) {
  let base = "main";
  let list = false;
  const extra = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--base") base = argv[++i];
    else if (argv[i] === "--list") list = true;
    else if (argv[i] === "--") {
      extra.push(...argv.slice(i + 1));
      break;
    } else extra.push(argv[i]);
  }
  const { mergeBase, files } = changedSince(base);
  const sel = selectTests(files);
  console.log(`changed since ${base} (merge-base ${mergeBase.slice(0, 8)}): ${files.length} file(s)`);
  for (const f of files) console.log(`  ${f}`);
  console.log(`vitest: ${sel.vitest.length} file(s)${sel.all ? " (all: the harness changed)" : ""}`);
  for (const v of sel.vitest) console.log(`  ${v.file}  (${v.why})`);
  console.log(`other suites: ${sel.tail.length}`);
  for (const t of sel.tail) console.log(`  ${t.cmd.join(" ")}`);
  if (list) return 0;

  let ok = run(["npx", "tsc", "--noEmit", "-p", "tsconfig.tests.json"]);
  if (sel.vitest.length) {
    const files = sel.vitest.map((v) => path.join(ROOT, v.file));
    ok = run(["npx", "vitest", "run", ...extra, ...files], {}, `npx vitest run ${extra.join(" ")} <the ${files.length} files above>`) && ok;
  }
  for (const t of sel.tail) ok = run(t.cmd, { PYTHONDONTWRITEBYTECODE: "1" }) && ok;
  console.log(ok ? "\ntest:changed passed (npm test is still the gate before a merge)" : "\ntest:changed FAILED");
  return ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
