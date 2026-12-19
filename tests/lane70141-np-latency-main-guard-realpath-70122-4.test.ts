// Lane 70141 (finding 70122-4): np-latency.mjs run through a symlinked path, or one with a space,
// must still run its main (exit 2 without --user, as every store script does), not exit 0 having
// done nothing. Node gives the main module's import.meta.url as its realpath, percent-encoded, so
// the guard compares it to pathToFileURL of argv[1]'s realpath. Controls: run by its real path it
// still checks --user, and imported (as its tests import seqGaps) it runs nothing.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { processEnv } from "./child-env";

const root = path.resolve(__dirname, "..");
const scratch = mkdtempSync(path.join(tmpdir(), "lb70141-np-"));
// Remove this file's temp dirs after its tests (finding 71003-1).
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const NP = path.join(root, "scripts", "np-latency.mjs");

function run(args: string[]) {
  const r = spawnSync(process.execPath, args, {
    cwd: root,
    encoding: "utf8",
    // No store URL: --user is checked before anything opens, so main exits 2 on its own.
    env: processEnv({ PATH: process.env.PATH!, HOME: scratch }),
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

describe("lane 70141: np-latency's main guard", () => {
  it("control: run by its real path, it checks --user", () => {
    const r = run([NP]);
    expect(r.status, r.out).toBe(2);
    expect(r.out).toMatch(/--user <uid> is required/);
  });

  it("control: imported, it runs nothing", () => {
    const r = run(["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(NP).href)})`]);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toBe("");
  });

  it("run through a symlinked scripts directory, it still checks --user", () => {
    const link = path.join(scratch, "scripts-link");
    symlinkSync(path.join(root, "scripts"), link);
    const r = run([path.join(link, "np-latency.mjs")]);
    expect(r.status, r.out).toBe(2);
    expect(r.out).toMatch(/--user <uid> is required/);
  });

  it("run through a path with a space, it still checks --user", () => {
    const link = path.join(scratch, "scripts link");
    symlinkSync(path.join(root, "scripts"), link);
    const r = run([path.join(link, "np-latency.mjs")]);
    expect(r.status, r.out).toBe(2);
    expect(r.out).toMatch(/--user <uid> is required/);
  });
});
