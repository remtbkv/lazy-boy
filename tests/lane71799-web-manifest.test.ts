import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { copy } from "./copy-text";

// Lane 71799, lane 71782's For Rem item 2: a web manifest, so a home-screen install opens
// standalone at /home and keeps its own storage count. The route file is Next's manifest
// convention; the test reads what it serves and checks the icon it names exists in public/.
describe("web manifest (71782 For Rem 2)", () => {
  it("serves a standalone app that opens at /home with an icon that exists", async () => {
    const mod = await import("../src/app/manifest");
    const m = mod.default();
    expect(m.name).toBe(copy("SH1"));
    expect(m.display).toBe("standalone");
    expect(m.start_url).toBe("/home");
    expect(m.scope).toBe("/");
    expect(m.icons?.length).toBeGreaterThan(0);
    for (const icon of m.icons ?? []) {
      expect(existsSync(join(process.cwd(), "public", icon.src.replace(/^\//, "")))).toBe(true);
    }
  });

  it("names no user, uid or session in the manifest body", async () => {
    const mod = await import("../src/app/manifest");
    const body = JSON.stringify(mod.default());
    expect(body).not.toMatch(/uid|session|token|@/i);
  });
});
