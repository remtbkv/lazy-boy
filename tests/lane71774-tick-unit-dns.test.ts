// Lane 71774: the tick worker's unit hid the Zenbook's resolver. On that WSL2 box /etc/resolv.conf
// links to /mnt/wsl/resolv.conf, and lazyboy-tick.service made all of /mnt inaccessible, so every
// lookup in the unit failed EAI_AGAIN and the worker never reached its lease (measured on the
// Zenbook: the unit's sandbox in a transient unit, red three times; the fix, green three times).
// Known answers over the unit file, with systemd's rules for the three settings it uses: a path
// under InaccessiblePaths= is unreadable; a path under TemporaryFileSystem= is gone unless a
// BindReadOnlyPaths=/BindPaths= entry puts it (or a parent) back; anything else stays.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const UNIT = path.join(__dirname, "..", "ops", "zenbook-tick", "lazyboy-tick.service");

function settings(text: string, key: string): string[] {
  return text
    .split("\n")
    .filter((l) => l.startsWith(`${key}=`))
    .flatMap((l) => l.slice(key.length + 1).trim().split(/\s+/))
    .filter(Boolean)
    .map((p) => p.replace(/^-/, "").split(":")[0]);
}

const under = (p: string, root: string) => p === root || p.startsWith(`${root.replace(/\/$/, "")}/`);

function reachable(text: string, p: string): boolean {
  if (settings(text, "InaccessiblePaths").some((r) => under(p, r))) return false;
  const binds = [...settings(text, "BindReadOnlyPaths"), ...settings(text, "BindPaths")];
  if (settings(text, "TemporaryFileSystem").some((r) => under(p, r))) return binds.some((b) => under(p, b));
  return true;
}

describe("lazyboy-tick.service keeps the resolver and hides the Windows drives", () => {
  const unit = readFileSync(UNIT, "utf8");

  it("the WSL resolver file /etc/resolv.conf links to stays readable", () => {
    expect(reachable(unit, "/mnt/wsl/resolv.conf")).toBe(true);
  });

  it("the Windows drives and WSL's interop sockets stay hidden", () => {
    expect(reachable(unit, "/mnt/c")).toBe(false);
    expect(reachable(unit, "/mnt/c/Users")).toBe(false);
    expect(reachable(unit, "/run/WSL")).toBe(false);
  });

  it("the model reads the old unit line as hiding the resolver (the regression)", () => {
    expect(reachable("InaccessiblePaths=-/mnt -/run/WSL\n", "/mnt/wsl/resolv.conf")).toBe(false);
  });
});
