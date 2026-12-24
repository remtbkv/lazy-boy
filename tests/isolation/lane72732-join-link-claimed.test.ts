// Lane 72732 (review of fix/72724-pages): an old join link whose request the person already claimed
// (they have an account) sends them to /login, with no message, instead of a blank form whose resend
// counts as a duplicate and shows a decoy "Sent!" that never resolves. A merely expired link still
// lands on the form. The claim keeps the request's join_hash so the link can tell the two apart.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));
vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));

import { ctx, resetContext } from "./authz-context";
import { freshAppDb, seedApprovedInvite, seedUser } from "./harness";
import { joinTokenHash, REQUEST_COOKIE } from "@/lib/request-cookie";
import { appTokenStore } from "@/lib/token-store-app";

let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number> = {}) => (await db.raw().execute({ sql, args })).rows;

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

/** The form's POST from the friend's first browser; its request cookie goes into the jar. */
async function sendRequest(email = "jo@example.com"): Promise<string> {
  const { POST } = await import("@/app/api/join/route");
  const r = await POST(
    new Request("https://lazy.example/api/join", {
      method: "POST",
      body: new URLSearchParams({ agree: "on", name: "Jo", email }).toString(),
      headers: { "content-type": "application/x-www-form-urlencoded" },
    }),
  );
  const header = r.headers.get("set-cookie");
  if (header) ctx.cookies.set(REQUEST_COOKIE, header.split(";")[0].slice(REQUEST_COOKIE.length + 1));
  return String((await q("SELECT id FROM requests WHERE email = :e", { e: email }))[0].id);
}
/** Rem approves, and the join link's token is stored by its hash. */
async function approveWithLink(rid: string, invitedAt = Date.now() - 1000): Promise<string> {
  await seedApprovedInvite(db.raw(), { rid, uid: "xxxxxxxxxxxx", invitedAt });
  const token = randomBytes(32).toString("base64url");
  await q("UPDATE requests SET join_hash = :h WHERE id = :id", { h: joinTokenHash(token), id: rid });
  return token;
}
const link = async (t: string) => {
  const { GET } = await import("@/app/api/join/link/route");
  // Another browser: no request cookie, no session.
  resetContext();
  return GET(new Request(`https://lazy.example/api/join/link?t=${t}`));
};

describe("GET /api/join/link once the person has connected", () => {
  it("a used link (its request claimed by the friend's sign-in) goes to /login, setting no cookie", async () => {
    const rid = await sendRequest();
    const token = await approveWithLink(rid);
    expect(await (await import("@/lib/auth")).signInDecision({ id: "sp-jo", account_id: "acct-jo" })).toBe(true);
    expect(await q("SELECT status FROM requests WHERE id = :id", { id: rid })).toEqual([{ status: "claimed" }]);
    const r = await link(token);
    expect(r.status).toBe(303);
    expect(r.headers.get("location")).toBe("/login");
    expect(r.headers.get("set-cookie")).toBeNull();
  });

  it("an expired, unclaimed link still lands on the form with no message", async () => {
    const rid = await sendRequest();
    const token = await approveWithLink(rid, Date.now() - 15 * 86_400_000);
    const r = await link(token);
    expect(r.headers.get("location")).toBe("/join?error=link");
    expect(r.headers.get("set-cookie")).toBeNull();
  });

  it("an unknown token still lands on the form", async () => {
    const r = await link(randomBytes(32).toString("base64url"));
    expect(r.headers.get("location")).toBe("/join?error=link");
  });
});
