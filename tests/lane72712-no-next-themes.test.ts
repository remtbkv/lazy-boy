// Lane 72712 (finding 70525-3, decided by lane 71590): `.ui-backup/` and the `next-themes` dependency
// are gone. next-themes was imported only by ui/sonner.tsx, and with no ThemeProvider in src its
// useTheme always answered no theme, so the Toaster fell back to "system"; the Toaster now passes
// "system" itself. Fails on: sonner.tsx importing next-themes again, the dependency back in
// package.json, the backup folder back, or a Toaster theme other than "system".
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "..");
const { Toaster } = await import("@/components/ui/sonner");

describe("70525-3: no next-themes, no .ui-backup", () => {
  it("the Toaster's theme is \"system\", with no theme hook", () => {
    const t = Toaster({}) as { props: Record<string, unknown> };
    expect(t.props.theme).toBe("system");
    expect(fs.readFileSync(path.join(ROOT, "src/components/ui/sonner.tsx"), "utf8")).not.toMatch(/next-themes|useTheme/);
  });

  it("a caller's theme still wins", () => {
    const t = Toaster({ theme: "dark" }) as { props: Record<string, unknown> };
    expect(t.props.theme).toBe("dark");
  });

  it("package.json has no next-themes and the backup folder is gone", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
    expect({ ...pkg.dependencies, ...pkg.devDependencies }).not.toHaveProperty("next-themes");
    expect(fs.existsSync(path.join(ROOT, ".ui-backup"))).toBe(false);
  });
});
