// Lane 71033, finding 70992-9: /login said "We only access your library to manage playlists.
// Nothing is shared." under the consent line, which /privacy contradicts (the app reads what is
// playing and what you recently played, and stores each song you play). COMMON.md:179 removes it
// and RULINGS.md:68-69 asks the text to promise nothing the app does not have.
//
// Rendered with react-dom/server as tests/legal-pages.test.ts does; auth() and the login action
// mocked.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { copy, html as escaped } from "./copy-text";

vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));

describe("70992-9: /login makes no promise the app breaks", () => {
  it("drops the library-only, nothing-shared line and keeps the consent line", async () => {
    const { default: LoginPage } = await import("@/app/(auth)/login/page");
    const html = renderToStaticMarkup(await LoginPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain(escaped(copy("AU2")));
    expect(html).toContain('href="/privacy"');
    expect(html).not.toContain("Nothing is shared");
    expect(html).not.toContain("We only access your library");
  });
});
