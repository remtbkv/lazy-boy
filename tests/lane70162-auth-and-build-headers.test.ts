// Lane 70162 (hand mutants over src/app/api/): two header promises no test held.
//   M74  src/app/api/auth/[...nextauth]/route.ts:8-13 rewrites "any `localhost` Location back to
//        127.0.0.1"; Auth.js's sign-in redirect carries the host twice (the target and its
//        URL-encoded callbackUrl), and `replace` instead of `replaceAll` leaves the callbackUrl on
//        localhost, where the 127.0.0.1 session cookie is not sent (local dev only).
//   M75  src/app/api/build/route.ts answers the current build id with `Cache-Control: no-store`,
//        the probe a pinned tab trusts over the now-playing beacon (docs/GOTCHAS.md "Deployment
//        skew + stale tabs"); no test read the header.
// Auth.js's handlers are stubbed to a fixed redirect.
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => {
  const redirect = () =>
    new Response(null, {
      status: 302,
      headers: {
        location: "http://localhost:3000/login?callbackUrl=http%3A%2F%2Flocalhost%3A3000%2Fhome",
      },
    });
  return { handlers: { GET: async () => redirect(), POST: async () => redirect() } };
});

describe("auth Location pinning and the build probe's headers (lane 70162, M74 M75)", () => {
  it("M74: every localhost in an Auth.js Location becomes 127.0.0.1, the callbackUrl's too", async () => {
    const { GET, POST } = await import("@/app/api/auth/[...nextauth]/route");
    for (const handler of [GET, POST]) {
      const res = await handler(new Request("http://127.0.0.1:3000/api/auth/signin") as never);
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe(
        "http://127.0.0.1:3000/login?callbackUrl=http%3A%2F%2F127.0.0.1%3A3000%2Fhome",
      );
    }
  });

  it("M75: /api/build answers no-store", async () => {
    const { GET } = await import("@/app/api/build/route");
    const res = GET();
    expect({ status: res.status, cacheControl: res.headers.get("cache-control") }).toEqual({ status: 200, cacheControl: "no-store" });
  });
});
