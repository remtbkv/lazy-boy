// Lane 70411: /login (src/app/(auth)/login/page.tsx) behaviors no test pinned, each found by a
// hand mutant that passed every test that names the page:
// - :14 `if (session && !session.error) redirect("/home");` a live session goes on to /home, and
//   a session whose refresh failed stays here (session-gate.ts:48 refuses it, so requirePageUser
//   sends /home back to /login: sending it on would loop);
// - :16 and :35-38 the `error` query parameter's message (src/lib/login-error.ts) is shown, in a
//   role="alert" box, only when there is one; a repeated parameter uses the first.
//
// Rendered with react-dom/server as tests/legal-pages.test.ts does; auth() and the login action
// mocked, redirect() throws a marker.
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const authMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth", () => ({ auth: authMock }));
vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));

const LIVE = { user: {}, uid: "aaaaaaaaaaaa", admin: true };

async function render(searchParams: { error?: string | string[] } = {}): Promise<string> {
  const { default: LoginPage } = await import("@/app/(auth)/login/page");
  return renderToStaticMarkup(await LoginPage({ searchParams: Promise.resolve(searchParams) }));
}
const alertText = (html: string) => {
  const m = html.match(/<p role="alert"[^>]*>([\s\S]*?)<\/p>/);
  return m ? m[1].replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'") : null;
};

beforeEach(() => {
  authMock.mockReset();
});

describe("70411: /login's redirect guard", () => {
  it("a live session is sent on to /home", async () => {
    authMock.mockResolvedValue(LIVE);
    const out = await render().then(
      () => "rendered the login page",
      (e: Error) => e.message,
    );
    console.log(`70411 live session: ${out} (want redirect /home)`);
    expect(out).toBe("redirect /home");
  });

  it("a session whose token refresh failed gets the login page, not /home", async () => {
    authMock.mockResolvedValue({ ...LIVE, error: "RefreshAccessTokenError" });
    const out = await render().then(
      (html) => (html.includes("Connect Spotify") ? "rendered the login page" : html),
      (e: Error) => e.message,
    );
    console.log(`70411 errored session: ${out} (want the login page)`);
    expect(out).toBe("rendered the login page");
  });

  it("control: no session renders the page with no alert", async () => {
    authMock.mockResolvedValue(null);
    const html = await render();
    expect(html).toContain("Connect Spotify");
    expect(html).not.toContain('role="alert"');
  });
});

describe("70411: /login's error text", () => {
  it("?error=SpotifyNotRegistered shows the allowlist message in an alert", async () => {
    authMock.mockResolvedValue(null);
    const t = alertText(await render({ error: "SpotifyNotRegistered" }));
    console.log(`70411 SpotifyNotRegistered alert: ${t}`);
    // 71732 L1 (lane 71715 section 2): the invite-only line.
    expect(t).toContain("Lazy Boy is invite-only, and Spotify doesn't know this account yet. Ask to join first.");
    expect(t).not.toContain("SpotifyNotRegistered");
  });

  it("an errored session with ?error=AccessDenied shows the no-invite-in-this-browser message (71732 L1; production's invite text before it, lane 71710)", async () => {
    authMock.mockResolvedValue({ ...LIVE, error: "RefreshAccessTokenError" });
    const t = alertText(await render({ error: "AccessDenied" }));
    expect(t).toBe("This browser doesn't have your invite. Open the link Rem sent you on this device, then connect again. Lost it? Ask Rem for a new one.");
  });

  it("a repeated ?error= shows the first value's message", async () => {
    authMock.mockResolvedValue(null);
    const t = alertText(await render({ error: ["AccessDenied", "Configuration"] }));
    console.log(`70411 repeated error alert: ${t}`);
    expect(t).toBe("This browser doesn't have your invite. Open the link Rem sent you on this device, then connect again. Lost it? Ask Rem for a new one.");
  });

  it("an unknown code is named in the fallback", async () => {
    authMock.mockResolvedValue(null);
    const t = alertText(await render({ error: "OAuthCallbackError" }));
    // 71732 L1: the generic line, then the code apart in small muted text.
    expect(t).toBe("Sign-in didn't finish. Try again.OAuthCallbackError");
  });
});
