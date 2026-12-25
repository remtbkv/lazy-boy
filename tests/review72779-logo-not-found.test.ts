// Review 72779 of fix/72777-jan7 (e7ae47fc). The (app) layout's header shows the playing song on the not-found and
// error pages too, so by lane 72777's own reason (Developer Policy II.4.1) each carries the logo. Fails on the branch.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/user-context", () => ({ useUid: () => "aaaaaaaaaaaa" }));
const marks = (html: string) => html.match(/data-spotify-mark/g)?.length ?? 0;

describe("review 72779, R3: the logo on the app's other pages", () => {
  it("not-found", async () => {
    const { default: Page } = await import("@/app/(app)/not-found");
    expect(marks(renderToStaticMarkup(createElement(Page)))).toBe(1);
  });
  it("error", async () => {
    const { default: Page } = await import("@/app/(app)/error");
    expect(marks(renderToStaticMarkup(createElement(Page, { error: new Error("x") })))).toBe(1);
  });
});
