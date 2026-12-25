// Lane 70946, finding 70827-2: the sign-in buttons on /reconnect ("Sign in again") and /login
// ("Connect Spotify") are 44px tall, in px, per COMMON.md:245 "Phone controls have 44px tap targets,
// the sign-in button included." Button's size="lg" alone is h-9 (2.25rem, 36px; less under den.css's
// 85% phone root), so each page passes h-[44px], which tailwind-merge keeps over h-9.
// Rendered with renderToStaticMarkup, as lane70411 and lane70684 do (the repo has no test DOM).
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { copy, html as escaped } from "./copy-text";

vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));

function submitClasses(html: string): string[] {
  const buttons = html.match(/<button[^>]*>/g) ?? [];
  const submit = buttons.filter((b) => /type="submit"/.test(b));
  expect(submit).toHaveLength(1);
  const m = submit[0].match(/class="([^"]*)"/);
  return m ? m[1].split(/\s+/) : [];
}

describe("70827-2: the sign-in buttons are 44px tall, in px", () => {
  it("/reconnect's Connect Spotify (its label since lane 72724)", async () => {
    const { default: Reconnect } = await import("@/app/(auth)/reconnect/page");
    const html = renderToStaticMarkup(await Reconnect());
    expect(html).toContain(escaped(copy("AC9")));
    const c = submitClasses(html);
    console.log(`70946 /reconnect height classes: ${c.filter((x) => /^h-/.test(x)).join(" ")}`);
    expect(c).toContain("h-[44px]");
    expect(c).not.toContain("h-9");
  });

  it("/login's Connect Spotify", async () => {
    const { default: LoginPage } = await import("@/app/(auth)/login/page");
    const html = renderToStaticMarkup(await LoginPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain(escaped(copy("AU2")));
    const c = submitClasses(html);
    console.log(`70946 /login height classes: ${c.filter((x) => /^h-/.test(x)).join(" ")}`);
    expect(c).toContain("h-[44px]");
    expect(c).not.toContain("h-9");
  });
});
