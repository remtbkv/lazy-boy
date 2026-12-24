// Lane 72732 (review of fix/72724-pages): the request form is the first screen on every path into a
// request (an old link's /?error=link reaches it without passing /login, and the form posts
// agree=on), so it always shows the consent line, with its Terms and Privacy links, above its
// submit. The screens after it (sent, approved, mismatch, declined) stay without it.
import { randomBytes } from "node:crypto";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));
vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));
vi.mock("next/navigation", async (orig) => ({ ...(await orig<typeof import("next/navigation")>()), useRouter: () => ({ refresh() {} }) }));

import { resetContext } from "./authz-context";
import { freshAppDb, seedUser } from "./harness";
import { appTokenStore } from "@/lib/token-store-app";

const CONSENT =
  "By connecting your Spotify account you agree to the Terms and the Privacy Policy. Lazy Boy is responsible for what happens with your Spotify data. Not that it does anything.";

let db: ReturnType<typeof freshAppDb>;
beforeEach(async () => {
  resetContext();
  db = freshAppDb();
  vi.stubEnv("TOKEN_KEYS", `v1:${randomBytes(32).toString("base64")}`);
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("AUTH_SECRET", "lane72732-auth-secret-0123456789abcdef");
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await appTokenStore().get("aaaaaaaaaaaa" as never);
  await seedUser(db.raw(), { uid: "aaaaaaaaaaaa", status: "active", admin: true });
});
afterEach(() => {
  db.close();
  resetContext();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const home = async (search: Record<string, string>) =>
  renderToStaticMarkup((await (await import("@/app/page")).default({ searchParams: Promise.resolve(search) } as never)) as ReactElement);
const prose = (h: string) =>
  h
    .replace(/<script[\s\S]*?<\/script>/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&#x27;|&apos;/g, "'")
    .replace(/\s+/g, " ");

describe("the form's consent line", () => {
  for (const [path, search] of [
    ["an old link's /?error=link (never passed /login)", { error: "link" }],
    ["Spotify's refusal, /?from=spotify", { from: "spotify" }],
    ["a refusal with a message, /?error=busy", { error: "busy" }],
  ] as const) {
    it(`${path}: the line, its Terms and Privacy links, above Send request`, async () => {
      const h = await home(search);
      expect(prose(h)).toContain("Almost there");
      expect(prose(h)).toContain(CONSENT);
      const form = h.slice(h.indexOf('action="/api/join"'), h.indexOf("</form>", h.indexOf('action="/api/join"')));
      expect(form).toContain('href="/terms"');
      expect(form).toContain('href="/privacy"');
      expect(form.indexOf('href="/terms"')).toBeLessThan(form.indexOf(">Send request</button>"));
    });
  }
});
