// Lane 71615, finding 70530-2: tsconfig.json excludes **/*.test.ts, so `npx tsc --noEmit` never
// typechecks a test file, and vitest only transpiles. tsconfig.tests.json typechecks the tests with
// the app's options, and `npm test` runs it first, so a type error in a test file fails the gate.
// This pins the wiring; the typecheck itself is the gate's first step.
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "..");
const json = (file: string) => JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));

describe("the tests typecheck gate (70530-2)", () => {
  it("tsconfig.tests.json takes the app's options and includes every test file", () => {
    expect(fs.existsSync(path.join(root, "tsconfig.tests.json"))).toBe(true);
    const cfg = json("tsconfig.tests.json") as { extends?: string; include?: string[]; exclude?: string[] };
    expect(cfg.extends).toBe("./tsconfig.json");
    expect(cfg.include).toContain("tests/**/*.ts");
    // The next-auth Session augmentation (src/types/next-auth.d.ts) the app's check sees too.
    expect(cfg.include).toContain("src/**/*.d.ts");
    expect(cfg.exclude ?? []).not.toContain("**/*.test.ts");
  });

  it("npm test runs that typecheck and fails when it fails", () => {
    const script = (json("package.json") as { scripts: Record<string, string> }).scripts.test;
    expect(script).toContain("tsc --noEmit -p tsconfig.tests.json || s=1;");
    expect(script.trimEnd().endsWith("exit $s")).toBe(true);
  });
});
