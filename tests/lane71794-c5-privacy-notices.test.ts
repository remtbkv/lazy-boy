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

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));

const text = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&#x27;|&apos;/g, "'").replace(/\s+/g, " ");
const RESPONSIBLE = "Lazy Boy is responsible for what happens with your Spotify data. Not that it does anything.";

describe("71779 C5: who is responsible, and what a person can do about cookies", () => {
  it("/privacy says Rem, not Spotify, is responsible, and how to manage cookies", async () => {
    const { default: Privacy } = await import("@/app/(legal)/privacy/page");
    const t = text(renderToStaticMarkup(createElement(Privacy)));
    expect(t).toContain("Rem, not Spotify, is responsible for what Lazy Boy does with your data, under this policy.");
    expect(t).toContain(
      "Your browser's settings let you see, delete or block cookies and site data; Lazy Boy needs its sign-in cookies, so deleting them signs you out and blocking them stops you signing in.",
    );
  });

  it("the /login consent line says it, inside the form with the Connect button", async () => {
    const { default: LoginPage } = await import("@/app/(auth)/login/page");
    const html = renderToStaticMarkup(await LoginPage({ searchParams: Promise.resolve({}) }));
    const form = text(html.slice(html.indexOf("<form"), html.indexOf("</form>")));
    expect(form).toContain("Connect Spotify");
    expect(form).toContain(RESPONSIBLE);
  });

  // Lane 72094: /join is a redirect; "/"'s sign-up screens hold its Connect Spotify buttons now. Lane
  // 72724: every one of them comes after /login's, whose line the person has seen, so none carries it
  // (Rem, Dec 23: "if you're in this page, you already seen it once").
  it("no Connect Spotify on /'s sign-up screens repeats it", async () => {
    const { SignupScreen } = await import("@/app/signup-screens");
    for (const screen of [{ kind: "approved" }, { kind: "declined" }, { kind: "mismatch", error: null }] as const) {
      const html = renderToStaticMarkup(createElement(SignupScreen, { screen }));
      const form = text(html.slice(html.indexOf("<form"), html.indexOf("</form>")));
      expect(form, screen.kind).toContain("Connect Spotify");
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
    expect(text(renderToStaticMarkup(createElement(Privacy)))).toContain(`Last updated ${TERMS_DATE}.`);
    expect(text(renderToStaticMarkup(createElement(Terms)))).toContain(`Last updated ${TERMS_DATE}.`);
  });
});
