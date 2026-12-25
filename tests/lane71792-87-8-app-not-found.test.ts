// Lane 71792, finding 71787-8 (the not-found half): notFound() under (app) (a link to a deleted
// playlist, /usage for a non-admin) had no not-found.js anywhere under src/app, so Next's
// built-in "This page could not be found." replaced the whole app shell. src/app/(app)/not-found.tsx
// now renders inside the (app) layout: the standard page container, a way back to the playlists,
// and one line of copy (pending Rem). No Next server runs here: the component is called as a
// function and its tree read.
import { describe, expect, it } from "vitest";
import { copy } from "./copy-text";

type El = { type: unknown; props: Record<string, unknown> };
const all = (n: unknown, out: El[] = []): El[] => {
  if (Array.isArray(n)) n.forEach((c) => all(c, out));
  else if (n && typeof n === "object" && "props" in n) {
    out.push(n as El);
    all((n as El).props.children, out);
  }
  return out;
};
const text = (n: unknown): string => {
  if (n == null || typeof n === "boolean") return "";
  if (typeof n === "string" || typeof n === "number") return String(n);
  if (Array.isArray(n)) return n.map(text).join("");
  if (typeof n === "object" && "props" in n) return text((n as El).props.children);
  return "";
};

describe("71787-8: (app)/not-found.tsx", () => {
  it("renders the standard page container with a link back to the playlists", async () => {
    const { default: AppNotFound } = await import("@/app/(app)/not-found");
    const el = (AppNotFound as () => El)();
    expect(el.type).toBe("main");
    expect(el.props.className).toBe("mx-auto w-full max-w-5xl flex-1 px-4 pb-24 pt-7 sm:px-6 sm:pb-20 sm:pt-6");
    const hrefs = all(el).map((e) => e.props.href).filter(Boolean);
    expect(hrefs).toEqual(["/playlists"]);
    expect(text(el)).toContain(copy("PD1"));
  });
});
