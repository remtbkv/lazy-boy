// Lane 70684: a2ae7548 (finding 70534-1) put `import "server-only"` at the top of token-core.ts so a
// client import fails the build instead of shipping the token refresh and the client-secret env names.
// vitest stubs server-only (tests/stubs/empty.ts), so no run notices the line going; read the source,
// as lane8592 reads db.ts's header. Only a static import counts: the guard works at build time.
// Lane 70747 adds the same case for ai/anthropic.ts, which a2ae7548 guarded too (the Anthropic key read).
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SRC = path.resolve(__dirname, "../src/lib");

describe("70534-1 guard: token-core.ts stays server-only", () => {
  it("imports server-only statically", () => {
    const src = readFileSync(path.join(SRC, "token-core.ts"), "utf8");
    expect(src).toMatch(/^import "server-only";$/m);
  });
});

describe("70534-1 guard: ai/anthropic.ts stays server-only", () => {
  it("imports server-only statically", () => {
    const src = readFileSync(path.join(SRC, "ai", "anthropic.ts"), "utf8");
    expect(src).toMatch(/^import "server-only";$/m);
  });
});
