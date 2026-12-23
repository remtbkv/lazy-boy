// Lane 71792, finding 71787-4: an error.js does not wrap the layout of its own segment (Next 16's
// docs, shipped at node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/error.md:
// "It does **not** wrap the `layout.js` or `template.js` above it in the same segment"). The (app)
// layout gates with requirePageUser(), which throws when the identity read fails, and the only
// boundary was (app)/error.tsx, so that throw reached Next's built-in error page and skipped the
// app's guarded reload, its js-error beacon and its copy. A root src/app/error.tsx now wraps the
// (app) layout with the same boundary. No Next server runs here: the test pins the files.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "..");
const read = (p: string) => readFileSync(path.join(root, p), "utf8");

describe("71787-4: a root error boundary wraps the (app) layout", () => {
  it("the (app) layout's gate can throw, which only a boundary above (app) catches", () => {
    expect(read("src/app/(app)/layout.tsx")).toMatch(/await requirePageUser\(\)/);
    expect(read("node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/error.md")).toContain(
      "It does **not** wrap the `layout.js` or `template.js` above it in the same segment.",
    );
  });

  it("src/app/error.tsx is a client module whose default export is the (app) boundary", async () => {
    const src = read("src/app/error.tsx");
    expect(src.trimStart().startsWith('"use client";')).toBe(true);
    const rootBoundary = (await import("@/app/error")).default;
    const appBoundary = (await import("@/app/(app)/error")).default;
    expect(rootBoundary).toBe(appBoundary);
  });
});
