// Lane 70684 (hand mutants over the auth pages), landed by lane 70746, findings 70684-1 and 70684-2:
// lines of /reconnect and /signed-out a user reads or clicks that no test pinned. Rendered with
// renderToStaticMarkup, as lane70536 and lane70537 do (the repo has no test DOM). The /reconnect form
// is checked on the element tree: its action must be the login action itself, since a form without one
// submits a GET back to /reconnect and signs nobody in. /signed-out's last-50 sentence (:13-14) is not
// pinned here while its wording is open as 70646-2 (Rem's call).
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ login: async () => {} }));
vi.mock("@/app/(app)/actions", () => ({ login: h.login }));
vi.mock("@/lib/auth", () => ({
  auth: async () => {
    throw new Error("an auth page called auth()");
  },
}));

function forms(node: ReactNode, out: ReactElement<{ action?: unknown }>[] = []) {
  if (Array.isArray(node)) node.forEach((n) => forms(n, out));
  else if (isValidElement<{ children?: ReactNode; action?: unknown }>(node)) {
    if (node.type === "form") out.push(node);
    forms(node.props.children, out);
  }
  return out;
}

const text = (html: string) =>
  html.replace(/<[^>]+>/g, "").replace(/&#x27;|&apos;/g, "'").replace(/\s+/g, " ");

describe("70684: /reconnect's sign-in button posts to the login action", () => {
  it("the page's one form has action={login}", async () => {
    const { default: Reconnect } = await import("@/app/(auth)/reconnect/page");
    const found = forms(Reconnect());
    expect(found).toHaveLength(1);
    expect(found[0].props.action).toBe(h.login);
  });
});

describe("70684: /signed-out says what it promises", () => {
  it("heads the page 'You're logged out' and says how to delete the history (production: Disconnect)", async () => {
    const { default: SignedOut } = await import("@/app/(auth)/signed-out/page");
    const html = renderToStaticMarkup(createElement(SignedOut));
    expect(html).toMatch(/<h1[^>]*>You(&#x27;|&apos;|')re logged out<\/h1>/);
    // Production's page names its Disconnect flow where main linked the Privacy Policy (lane 71710 converge).
    expect(text(html)).toContain("To delete it, sign in and choose Disconnect.");
  });
});
