// Bundle the tick worker: main.ts and everything it imports from src/ into one file,
// dist/worker.mjs, that Node 22 runs with no node_modules beside it (lane 71797).
//
//   node ops/zenbook-tick/build.mjs        (from the repo root, after npm ci)
//
// The same src/lib code the route runs, with five swaps, all here:
//   - `@/` is src/ (tsconfig's paths);
//   - server-only is empty and next/cache a passthrough (as vitest.config.ts makes them);
//   - Next's runtime modules and src/lib/auth.ts are stand-ins that throw if reached
//     (stubs/), so neither Next nor Auth.js is in the bundle;
//   - @libsql/client is its web build (https:// over fetch, no native sqlite).
// Then the guard: the build fails when any module that holds or reaches a Vercel-only power is in
// the bundle (Next, Auth.js, src/lib/auth.ts, the native libsql). Rolldown comes with vitest's vite.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const SRC = path.join(ROOT, "src");
const STUBS = path.join(HERE, "stubs");
const OUT = process.argv[2] ? path.resolve(process.argv[2]) : path.join(HERE, "dist", "worker.mjs");

const require = createRequire(path.join(ROOT, "package.json"));
let rolldown;
try {
  rolldown = await import(require.resolve("rolldown"));
} catch {
  console.error("build: rolldown is not installed (npm ci installs it with vitest)");
  process.exit(1);
}

const NEXT_RUNTIME = /^(next|next-auth|@auth\/core)(\/|$)/;

/** Modules the worker must never carry. */
export const FORBIDDEN = [
  /[\\/]node_modules[\\/]next[\\/]/,
  /[\\/]node_modules[\\/]next-auth[\\/]/,
  /[\\/]node_modules[\\/]@auth[\\/]/,
  /[\\/]node_modules[\\/]libsql[\\/]/,
  /[\\/]@libsql[\\/]client[\\/]lib-esm[\\/](node|sqlite3)\.js$/,
  /[\\/]src[\\/]lib[\\/]auth\.ts$/,
];

const swaps = {
  name: "lazyboy-tick-worker",
  async resolveId(source, importer) {
    if (source === "server-only") return path.join(STUBS, "empty.mjs");
    if (source === "next/cache") return path.join(STUBS, "next-cache.mjs");
    if (source === "@/lib/auth") return path.join(STUBS, "vercel-auth.mjs");
    if (NEXT_RUNTIME.test(source)) return path.join(STUBS, "next-runtime.mjs");
    if (source === "@libsql/client") return require.resolve("@libsql/client/web");
    if (source.startsWith("@/")) return this.resolve(path.join(SRC, source.slice(2)), importer, { skipSelf: true });
    return null;
  },
};

const bundle = await rolldown.rolldown({
  input: path.join(HERE, "main.ts"),
  platform: "node",
  plugins: [swaps],
  resolve: { conditionNames: ["node", "import", "default"] },
  onLog(level, log, handler) {
    // A missing export from a stand-in is a build error, never a runtime surprise.
    if (log.code === "MISSING_EXPORT") throw new Error(log.message);
    handler(level, log);
  },
});
const { output } = await bundle.write({ file: OUT, format: "esm", codeSplitting: false });
await bundle.close();

const ids = output.flatMap((o) => (o.type === "chunk" ? o.moduleIds : []));
const bad = ids.filter((id) => FORBIDDEN.some((re) => re.test(id)));
if (bad.length) {
  console.error(`build: the worker bundle reaches Vercel-only modules:\n  ${bad.join("\n  ")}`);
  process.exit(1);
}
console.log(`build: ${path.relative(ROOT, OUT)}, ${ids.length} modules, none Vercel-only`);
