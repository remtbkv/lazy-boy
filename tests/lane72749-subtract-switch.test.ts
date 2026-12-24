// Lane 72749 (Rem, Dec 24, 2026): Subtract's Base | Subtract switch marks its selected side as Home's
// Songs | Artists does, from one function, and its explanation is Rem's wording.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { switchSide } from "@/lib/switch-side";
import { PLAYLISTS, home, reset, text } from "./lane70405-harness";

vi.mock("react", async (orig) => (await import("./lane70405-harness")).hooks(await orig<typeof import("react")>()) as never);
vi.mock("@/app/(app)/actions", () => ({}));
vi.mock("@/components/user-context", () => ({ useUid: () => "ownerownerow" }));
vi.mock("@/components/now-playing-context", () => ({ useNowPlaying: () => ({}) }));
vi.mock("@/components/playlists-sync", () => ({ PlaylistsSync: () => null }));

const { ActionDock } = await import("@/app/(app)/home/dock");

beforeEach(() => {
  reset();
  vi.stubGlobal("window", { innerWidth: 1200, addEventListener: () => {}, removeEventListener: () => {} });
  vi.stubGlobal("document", { body: { style: { overflow: "auto" } } });
});
afterEach(() => vi.unstubAllGlobals());

const PROPS = { playlists: PLAYLISTS, backupPref: false, syncedAt: null };
const classes = (e: { props: Record<string, unknown> } | undefined) => String(e!.props.className).split(" ");
const ON = switchSide(true).split(" ");

it("the selected side is the light ink with dark text, and moves with the press", () => {
  expect(ON).toEqual(["bg-foreground", "text-background"]);
  const h = home(ActionDock, PROPS);
  h.pill("Subtract");
  expect(classes(h.groupBtn("Base"))).toEqual(expect.arrayContaining(ON));
  expect(classes(h.groupBtn("Subtract"))).not.toContain("bg-foreground");
  h.press(h.groupBtn("Subtract"));
  expect(classes(h.groupBtn("Subtract"))).toEqual(expect.arrayContaining(ON));
  expect(classes(h.groupBtn("Base"))).not.toContain("bg-foreground");
});

it("both switches take their colors from switchSide", () => {
  for (const f of ["den-home.tsx", "dock.tsx"]) {
    const src = readFileSync(path.join(process.cwd(), "src/app/(app)/home", f), "utf8");
    expect(src.match(/switchSide\(/g), f).toHaveLength(1);
    expect(src, f).not.toContain("bg-foreground text-background");
  }
});

it("the sheet explains Subtract in Rem's words", () => {
  const h = home(ActionDock, PROPS);
  h.pill("Subtract");
  expect(h.sheetEls().map((e) => (e.type === "p" ? text(e) : ""))).toContain(
    "Pick base playlist, then the one(s) to subtract from it. See which songs are unique vs. shared.",
  );
});
