// Lane 71794, Spotify-terms change 71779 C5. Developer Terms V.12.7: the privacy policy gives notice
// "about users' options for cookie management". Appendix A §5.1(ii): the linking request gives
// notice "that Developer, not Spotify, is responsible for its processing of that data under
// Developer's own privacy policy". Known answers: /privacy carries both sentences; both consent
// lines (/login and /join's approved state, each beside its Connect Spotify button; since lane
// 72094 /join's moved to "/"'s approved, declined and e-mail-mismatch screens) carry the
// second; and TERMS_VERSION moved, so /privacy and /terms show the new date and the next person to
// join accepts the new text (privacy/page.tsx's own rule).
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { copy, ESCAPED, unescape } from "./copy-text";

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));

const text = (html: string) => html.replace(/<[^>]+>/g, "").replace(ESCAPED, unescape).replace(/\s+/g, " ");
const RESPONSIBLE = copy("AU3", { terms: copy("AU4"), privacy: copy("AU5") });

describe("71779 C5: who is responsible, and what a person can do about cookies", () => {
  it("/privacy says Rem, not Spotify, is responsible, and how to manage cookies", async () => {
    const { default: Privacy } = await import("@/app/(legal)/privacy/page");
    const t = text(renderToStaticMarkup(createElement(Privacy)));
    expect(t).toContain(copy("LG7", { terms: copy("LG1") }));
    expect(t).toContain(copy("LG22"));
  });

  it("the /login consent line says it, inside the form with the Connect button", async () => {
    const { default: LoginPage } = await import("@/app/(auth)/login/page");
    const html = renderToStaticMarkup(await LoginPage({ searchParams: Promise.resolve({}) }));
    const form = text(html.slice(html.indexOf("<form"), html.indexOf("</form>")));
    expect(form).toContain(copy("AU2"));
    expect(form).toContain(RESPONSIBLE);
  });

  // Lane 72094: /join is a redirect; "/"'s sign-up screens hold its Connect Spotify buttons now. Lane
  // 72724: every one of them comes after /login's, whose line the person has seen, so none carries it
  // (Rem, Dec 23: "if you're in this page, you already seen it once").
  it("no Connect Spotify on /'s sign-up screens repeats it", async () => {
    const { SignupScreen } = await import("@/app/signup-screens");
    for (const [screen, button] of [[{ kind: "approved" }, "T24"], [{ kind: "declined" }, "T14"], [{ kind: "mismatch", error: null }, "T26"]] as const) {
      const html = renderToStaticMarkup(createElement(SignupScreen, { screen }));
      const form = text(html.slice(html.indexOf("<form"), html.indexOf("</form>")));
      expect(form, screen.kind).toContain(copy(button));
      expect(text(html), screen.kind).not.toContain(RESPONSIBLE);
    }
  });

  it("moves TERMS_VERSION, and both pages show the new date", async () => {
    const { TERMS_DATE, TERMS_VERSION } = await import("@/lib/terms");
    // At least C5's day: a later change moves it on (lane 71758's 71727 row 10, Dec 20, 2026).
    expect(TERMS_VERSION >= "2026-12-19").toBe(true);
    expect(TERMS_DATE).toMatch(/^December \d{1,2}, 2026$/);
    const { default: Privacy } = await import("@/app/(legal)/privacy/page");
    const { default: Terms } = await import("@/app/(legal)/terms/page");
    expect(text(renderToStaticMarkup(createElement(Privacy)))).toContain(copy("LG6", { date: TERMS_DATE }));
    expect(text(renderToStaticMarkup(createElement(Terms)))).toContain(copy("LG44", { date: TERMS_DATE }));
  });
});
