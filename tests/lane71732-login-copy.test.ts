// Lane 71732, L1 of lane 71715's onboarding design (section 2): /login's failure lines, worded for
// a friend; a link to /join only while sign-ups are open (SIGNUPS=invite); the generic line no
// longer prints Auth.js's code inside the sentence, which sits apart in small muted text.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loginErrorCode, loginErrorMessage } from "@/lib/login-error";

const authMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth", () => ({ auth: authMock }));
vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));

const NOT_REGISTERED = "Lazy Boy is invite-only, and Spotify doesn't know this account yet. Ask to join first.";
const NO_INVITE =
  "This browser doesn't have your invite. Open the link Rem sent you on this device, then connect again. Lost it? Ask Rem for a new one.";
const FAILED = "Sign-in didn't finish. Try again.";

beforeEach(() => {
  authMock.mockReset();
  authMock.mockResolvedValue(null);
});
afterEach(() => vi.unstubAllEnvs());

async function login(params: Record<string, string> = {}): Promise<string> {
  const { default: LoginPage } = await import("@/app/(auth)/login/page");
  return renderToStaticMarkup(await LoginPage({ searchParams: Promise.resolve(params) })).replace(/&#x27;/g, "'");
}

describe("loginErrorMessage, section 2's /login rows", () => {
  it("Spotify's 403 with no request, an allowed account with no invite in this browser, any other failure", () => {
    expect(loginErrorMessage("SpotifyNotRegistered")).toBe(NOT_REGISTERED);
    expect(loginErrorMessage("AccessDenied")).toBe(NO_INVITE);
    expect(loginErrorMessage("Configuration")).toBe(FAILED);
    expect(loginErrorMessage("OAuthCallbackError")).toBe(FAILED);
  });
  it("the code to show apart: only for the generic line, only code-shaped", () => {
    expect(loginErrorCode("Configuration")).toBe("Configuration");
    expect(loginErrorCode("OAuthCallbackError")).toBe("OAuthCallbackError");
    expect(loginErrorCode("AccessDenied")).toBeNull();
    expect(loginErrorCode("SpotifyNotRegistered")).toBeNull();
    expect(loginErrorCode("AccountDeleted", "2026-10-20")).toBeNull();
    expect(loginErrorCode("Call Rem on 555 0100")).toBeNull();
    expect(loginErrorCode("x".repeat(41))).toBeNull();
    expect(loginErrorCode(undefined)).toBeNull();
  });
});

// Lane 72094 (Rem, Dec 21): one Connect Spotify button and no "Ask to join" link in either mode; a
// refused account comes back to "/", which asks for the request. Section 2's 403 line stays for
// SIGNUPS=owner, the one mode whose 403 still lands here.
describe("/login", () => {
  it("has no /join link, open (SIGNUPS=invite) or shut (owner or unset)", async () => {
    vi.stubEnv("SIGNUPS", "invite");
    expect(await login()).not.toContain('href="/join"');
    vi.stubEnv("SIGNUPS", "owner");
    expect(await login()).not.toContain('href="/join"');
    vi.stubEnv("SIGNUPS", "");
    expect(await login({ error: "SpotifyNotRegistered" })).not.toContain('href="/join"');
  });
  it("Spotify's 403 without a request: section 2's line, and no /join link", async () => {
    vi.stubEnv("SIGNUPS", "owner");
    const html = await login({ error: "SpotifyNotRegistered" });
    expect(html.replace(/<[^>]+>/g, "")).toContain(NOT_REGISTERED);
    expect(html).not.toContain('href="/join"');
  });
  it("the generic line carries no code in the sentence; the code sits apart in small muted text", async () => {
    const html = await login({ error: "Configuration" });
    const alert = html.slice(html.indexOf('role="alert"'), html.indexOf("</p>", html.indexOf('role="alert"')));
    expect(alert).toContain(`>${FAILED}<`);
    expect(alert).toMatch(/<span class="[^"]*text-xs text-muted-foreground[^"]*">Configuration<\/span>/);
    expect(html).not.toContain("(Configuration)");
  });
  it("a sentence in the error parameter is not printed", async () => {
    const html = await login({ error: "Call Rem on 555 0100" });
    expect(html).toContain(FAILED);
    expect(html).not.toContain("555");
  });
});
