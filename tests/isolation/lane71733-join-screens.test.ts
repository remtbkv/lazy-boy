// Lane 71733 (lane 71715's onboarding design, L3, §1.2-1.5): /join's form screen opens on the form
// with a help line under each field, the detail text after it.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));

const html = async (p: Record<string, unknown>) => {
  const { JoinView } = await import("@/app/(auth)/join/join-view");
  return renderToStaticMarkup(createElement(JoinView, { state: null, ...p } as never));
};
const text = (h: string) => h.replace(/<[^>]+>/g, "").replace(/&#x27;/g, "'");

describe("/join's form screen (§1.2)", () => {
  it("the intro line, then the form, then the counter, then the detail text", async () => {
    const h = text(await html({ held: 2 }));
    const at = (s: string) => {
      const i = h.indexOf(s);
      expect(i, s).toBeGreaterThanOrEqual(0);
      return i;
    };
    const intro = at("Lazy Boy keeps your Spotify listening history and tidies your playlists. It's Rem's app, with room for four friends.");
    const email = at("Your Spotify e-mail");
    const button = at("Ask to join");
    const counter = at("2 of 5 spots taken");
    const detail = at("What works:");
    expect(intro).toBeLessThan(email);
    expect(email).toBeLessThan(button);
    expect(button).toBeLessThan(counter);
    expect(counter).toBeLessThan(detail);
    expect(at("What can be lost:")).toBeGreaterThan(button);
  });

  it("each field carries its help line, tied to the input", async () => {
    const h = await html({});
    expect(text(h)).toContain("The one you log in to Spotify with. Not sure? Check spotify.com/account.");
    expect(text(h)).toContain("So Rem knows who's asking.");
    const input = (name: string) => h.match(new RegExp(`<input[^>]*name="${name}"[^>]*>`))?.[0] ?? "";
    expect(input("email")).toContain('aria-describedby="join-email-help"');
    expect(input("name")).toContain('aria-describedby="join-name-help"');
    expect(h).toMatch(/id="join-email-help"[^>]*>The one you log in to Spotify with/);
    expect(h).toMatch(/id="join-name-help"[^>]*>So Rem knows who/);
  });

  it("no intro line or help line where there is no form", async () => {
    for (const p of [{ closed: true }, { state: "pending" }, { state: "approved" }]) {
      const h = text(await html(p));
      expect(h).not.toContain("room for four friends");
      expect(h).not.toContain("spotify.com/account");
    }
  });
});
