#!/usr/bin/env node
// `npm run lint:changed`: eslint on the files changed since main (the same list `npm run test:changed`
// reads), for the loop while working. `npm run lint` stays the check before a merge: a rule that
// looks across files can still fail there.
//
// usage: node scripts/lint-changed.mjs [--base <ref>] [--list]
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { changedSince } from "./test-changed.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LINTED = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const IGNORED = [/^\.next\//, /^out\//, /^build\//, /^next-env\.d\.ts$/, /^ops\/zenbook-tick\/dist\//];

/** The changed paths eslint would lint: a linted extension, still on disk, not in eslint.config.mjs's ignores. */
export function lintable(files, root = ROOT) {
  return files.filter(
    (f) => LINTED.test(f) && !IGNORED.some((re) => re.test(f)) && fs.existsSync(path.join(root, f)),
  );
}

function main(argv) {
  let base = "main";
  let list = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--base") base = argv[++i];
    else if (argv[i] === "--list") list = true;
  }
  const files = lintable(changedSince(base).files);
  console.log(`lint:changed: ${files.length} file(s) changed since ${base}`);
  for (const f of files) console.log(`  ${f}`);
  // eslint with no paths lints the whole tree, so an empty list must stop here.
  if (list || !files.length) return 0;
  const r = spawnSync("npx", ["eslint", ...files], { cwd: ROOT, stdio: "inherit" });
  return r.status ?? 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
