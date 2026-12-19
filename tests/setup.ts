// Runs before each test file's imports. Point the store at a throwaway local SQLite file —
// NEVER the funnel/Zenbook — unique per process so parallel files can't collide.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, onTestFinished } from "vitest";

// A script a test spawns opens the client with Turso's rule for a statement's args, as this
// process does through vitest.config.ts's alias (tests/stubs/libsql-client.mjs).
const preload = `--import=${path.resolve(__dirname, "stubs/turso-args-preload.mjs")}`;
if (!process.env.NODE_OPTIONS?.includes(preload)) {
  process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, preload].filter(Boolean).join(" ");
}

const dir = mkdtempSync(path.join(tmpdir(), "lazyboy-sim-"));
process.env.TURSO_DATABASE_URL = `file:${path.join(dir, "sim.db")}`;
// Remove this file's dir once its tests are done (finding 71000-1: one dir per file piled up
// in TMPDIR). Registered first, so it runs after the file's own afterAll hooks. A test that
// re-imports this file (setup-isolation.test.ts) is inside a running test, where an afterAll
// never runs, so that copy removes its dir when the test finishes.
const removeDir = () => rmSync(dir, { recursive: true, force: true });
if (expect.getState().currentTestName === undefined) afterAll(removeDir);
else onTestFinished(removeDir);
delete process.env.TURSO_AUTH_TOKEN;
// The telemetry store (docs/STORE_MIGRATION.md §5) shares that file unless a test file sets
// its own; an inherited TELEMETRY_* would point the log rows at the real Zenbook.
delete process.env.TELEMETRY_DATABASE_URL;
delete process.env.TELEMETRY_AUTH_TOKEN;
// The owner (multi-user Phase 1): forUser() maps this uid to Rem's database, which is the file
// above. A test about an unset or different owner sets its own; the per-user template is
// unset unless a test provisions its own files (tests/isolation/).
process.env.OWNER_UID = "ownerownerow";
// Lane 71710: production's forUser serves only a uid an identity read or a claim has named in this
// process (db.ts userDbNames). Main's suites reach the owner's store through pages, actions and
// routes with no identity read, so the owner's database is named here, as Phase 1 named it: Rem's
// `lazyboy`, the file above. Every other uid still has to be named first.
{
  const g = globalThis as unknown as { __lbUserDbNames?: Map<string, string> };
  (g.__lbUserDbNames ??= new Map()).set("ownerownerow", "lazyboy");
}
delete process.env.STORE_URL_TEMPLATE;
delete process.env.VERCEL_ENV;
