// Review 72779 of fix/72777-jan7 (e7ae47fc): the (app) layout's header shows the playing song on the not-found and
// error pages too, so each needs the logo (Developer Policy II.4.1). Lane 72781: that header now carries it
// (lane72781-header-logo.test.ts), so the pages themselves carry none (Rem, Dec 24).
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/user-context", () => ({ useUid: () => "aaaaaaaaaaaa" }));
const marks = (html: string) => html.match(/data-spotify-mark/g)?.length ?? 0;

describe("review 72779, R3: the not-found and error pages leave the logo to the header", () => {
  it("not-found", async () => {
    const { default: Page } = await import("@/app/(app)/not-found");
    expect(marks(renderToStaticMarkup(createElement(Page)))).toBe(0);
  });
  it("error", async () => {
    const { default: Page } = await import("@/app/(app)/error");
    expect(marks(renderToStaticMarkup(createElement(Page, { error: new Error("x") })))).toBe(0);
  });
});
