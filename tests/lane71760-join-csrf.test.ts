// Lane 71760, finding 71724 F1: POST /api/join refuses a cross-site form post before it reads the
// body, so a page elsewhere cannot store a request or replace a visitor's request cookie. The form's
// own post (Sec-Fetch-Site same-origin, or an older browser's matching Origin) and a client that
// sends neither header still store as before. Harness: tests/lane71724-join-surface.test.ts's.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appTokenStore } from "@/lib/token-store-app";
import { freshAppDb, seedUser } from "./isolation/harness";

vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));
vi.mock("next/headers", async () => (await import("./isolation/authz-context")).nextHeadersMock());

let db: ReturnType<typeof freshAppDb>;
const count = async () => Number((await db.raw().execute("SELECT count(*) AS n FROM requests")).rows[0].n);

beforeEach(async () => {
  db = freshAppDb();
  vi.stubEnv("TOKEN_KEYS", `v1:${randomBytes(32).toString("base64")}`);
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("AUTH_SECRET", "lane71760-auth-secret-0123456789abcdef");
  vi.spyOn(console, "error").mockImplementation(() => {});
  await appTokenStore().get("aaaaaaaaaaaa" as never);
  await seedUser(db.raw(), { uid: "aaaaaaaaaaaa", status: "active", admin: true });
});
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

let n = 0;
async function post(headers: Record<string, string>) {
  const { POST } = await import("@/app/api/join/route");
  const body = `email=${encodeURIComponent(`p${n++}@example.com`)}&agree=on`;
  return POST(
    new Request("https://lazy.example/api/join", {
      method: "POST",
      body,
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    }),
  );
}

describe("71724 F1: a cross-site form post", () => {
  it("is refused with 403, no Set-Cookie and nothing stored, whichever header shows it", async () => {
    const cases: Record<string, Record<string, string>> = {
      "Sec-Fetch-Site cross-site": { "sec-fetch-site": "cross-site", origin: "https://evil.example" },
      "Sec-Fetch-Site same-site (another *.vercel.app is another site, but not this origin)": {
        "sec-fetch-site": "same-site",
        origin: "https://other.lazy.example",
      },
      "Sec-Fetch-Site cross-site with a forged matching Origin": { "sec-fetch-site": "cross-site", origin: "https://lazy.example" },
      "an older browser: Origin elsewhere, no Sec-Fetch-Site": { origin: "https://evil.example", host: "lazy.example" },
      "an older browser: Origin elsewhere, X-Forwarded-Host names the app": {
        origin: "https://evil.example",
        "x-forwarded-host": "lazy.example",
      },
      "Origin: null (a sandboxed frame or a redirect across origins)": { origin: "null", host: "lazy.example" },
    };
    for (const [why, headers] of Object.entries(cases)) {
      const r = await post(headers);
      expect(r.status, why).toBe(403);
      expect(r.headers.get("set-cookie"), why).toBeNull();
      expect(r.headers.get("location"), why).toBeNull();
    }
    expect(await count()).toBe(0);
  });

  it("the form's own post still stores and sets the cookie", async () => {
    const cases: Record<string, Record<string, string>> = {
      "Sec-Fetch-Site same-origin": { "sec-fetch-site": "same-origin", origin: "https://lazy.example" },
      "Sec-Fetch-Site none": { "sec-fetch-site": "none" },
      "an older browser: Origin matches Host": { origin: "https://lazy.example", host: "lazy.example" },
      "an older browser: Origin matches X-Forwarded-Host's first entry": {
        origin: "https://lazy.example",
        "x-forwarded-host": "lazy.example, proxy.internal",
        host: "proxy.internal",
      },
      "an older browser behind no proxy header: Origin matches the request URL": { origin: "https://lazy.example" },
      "no browser headers at all (curl, a test)": {},
    };
    for (const [why, headers] of Object.entries(cases)) {
      await db.raw().execute("DELETE FROM requests"); // one at a time, under JOIN_PER_HOUR
      const r = await post(headers);
      expect(r.status, why).toBe(303);
      expect(r.headers.get("location"), why).toBe("/join");
      expect(r.headers.get("set-cookie") ?? "", why).toMatch(/^lb-request=/);
      expect(await count(), why).toBe(1);
    }
  });
});
