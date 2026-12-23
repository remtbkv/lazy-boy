// Lane 71760, finding 71724 F3: the request form tells no stranger whether an address has asked to join.
// A post for an address with an open request (pending or approved) is answered as a new address is: the
// same 303, a request cookie of the same shape, and a /join that reads the same. Its cookie is a decoy
// that names no request, so it opens nothing. Under a cap the two get the same refusal.
// Harness: tests/lane71724-join-surface.test.ts's.
import { randomBytes } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JOIN_PENDING_CAP, JOIN_PER_HOUR } from "@/lib/app-db";
import { resolveSignIn } from "@/lib/identity-read";
import { isDecoyRequestCookie, REQUEST_COOKIE, signRequestCookie, verifyRequestCookie } from "@/lib/request-cookie";
import { appTokenStore } from "@/lib/token-store-app";
import { ctx, resetContext } from "./isolation/authz-context";
import { freshAppDb, seedApprovedInvite, seedUser } from "./isolation/harness";

vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));
vi.mock("next/headers", async () => (await import("./isolation/authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./isolation/authz-context")).nextServerMock(await orig()));
// "/"'s waiting screen polls through the app router, which a static render does not mount.
vi.mock("next/navigation", async (orig) => ({ ...(await orig<typeof import("next/navigation")>()), useRouter: () => ({ refresh() {} }) }));

const SECRET = "lane71760-auth-secret-0123456789abcdef";
const HOUR = 3_600_000;
let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number> = {}) => (await db.raw().execute({ sql, args })).rows;
const snapshot = async () =>
  JSON.stringify([await q("SELECT * FROM users ORDER BY uid"), await q("SELECT * FROM requests ORDER BY id")]);

beforeEach(async () => {
  db = freshAppDb();
  resetContext();
  vi.stubEnv("TOKEN_KEYS", `v1:${randomBytes(32).toString("base64")}`);
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("AUTH_SECRET", SECRET);
  vi.spyOn(console, "error").mockImplementation(() => {});
  await appTokenStore().get("aaaaaaaaaaaa" as never);
  await seedUser(db.raw(), { uid: "aaaaaaaaaaaa", status: "active", admin: true });
});
afterEach(() => {
  db.close();
  resetContext();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const form = (email: string) => `email=${encodeURIComponent(email)}&agree=on`;
async function post(email: string) {
  const { POST } = await import("@/app/api/join/route");
  return POST(
    new Request("https://lazy.example/api/join", {
      method: "POST",
      body: form(email),
      headers: { "content-type": "application/x-www-form-urlencoded" },
    }),
  );
}
const cookieOf = (r: Response) => {
  const c = r.headers.get("set-cookie");
  return c ? c.split(";")[0].slice(REQUEST_COOKIE.length + 1) : null;
};
// The Set-Cookie with its value's id, expiry and mac blanked: what a stranger can compare.
const shape = (r: Response) => (r.headers.get("set-cookie") ?? "").replace(/^lb-request=v1\.[a-z2-7]{12}\.[0-9]+\.[A-Za-z0-9_-]{43};/, "lb-request=v1.ID.EXP.MAC;");
// Lane 72094: "/" shows the request's state, where /join did (/join only redirects there now).
async function joinPage(cookie: string | null, search: Record<string, string> = {}) {
  resetContext();
  if (cookie) ctx.cookies.set(REQUEST_COOKIE, cookie);
  return renderToStaticMarkup(await (await import("@/app/page")).default({ searchParams: Promise.resolve(search) }));
}

describe("71724 F3: an address's open request is not disclosed", () => {
  it("pending or approved, the answer and the page it leads to match a new address's", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const asked = verifyRequestCookie(cookieOf(await post("pending@example.com")), Date.now())!;
    const approved = verifyRequestCookie(cookieOf(await post("approved@example.com")), Date.now())!;
    await seedApprovedInvite(db.raw(), { rid: approved, uid: "xxxxxxxxxxxx", invitedAt: Date.now() - 1000 });
    for (const taken of ["pending@example.com", "Approved@Example.com "]) {
      const before = await snapshot();
      const probe = await post(taken);
      expect(await snapshot(), taken).toBe(before);
      const fresh = await post(`new-${taken.trim().toLowerCase()}`);
      expect(probe.status, taken).toBe(fresh.status);
      expect(probe.headers.get("location"), taken).toBe(fresh.headers.get("location"));
      expect(shape(probe), taken).toBe(shape(fresh));
      expect(shape(probe), taken).toMatch(/^lb-request=v1\.ID\.EXP\.MAC; Path=\/; Max-Age=1209600; HttpOnly; SameSite=Lax; Secure$/);
      const decoy = cookieOf(probe)!;
      expect(verifyRequestCookie(decoy, Date.now()), taken).not.toBeNull();
      expect([asked, approved], taken).not.toContain(verifyRequestCookie(decoy, Date.now()));
      expect(await joinPage(decoy), taken).toBe(await joinPage(cookieOf(fresh)));
      await q("DELETE FROM requests WHERE email LIKE 'new-%'");
      vi.setSystemTime(Date.now() + HOUR); // past the hourly window for the next round
    }
  });

  it("the decoy opens nothing: a sign-in carrying it claims nothing and writes nothing, as a pending request's does", async () => {
    const rid = verifyRequestCookie(cookieOf(await post("friend@example.com")), Date.now())!;
    await seedApprovedInvite(db.raw(), { rid, uid: "xxxxxxxxxxxx", invitedAt: Date.now() - 1000 });
    const decoy = verifyRequestCookie(cookieOf(await post("friend@example.com")), Date.now())!;
    const before = await snapshot();
    expect(await resolveSignIn({ id: "sp-s", account_id: "acct-stranger" }, Date.now(), decoy)).toEqual({ kind: "refused", code: "AccessDenied" });
    expect(await snapshot()).toBe(before);
  });

  it("under each cap the address already asked for gets the refusal a new address gets", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    await post("taken@example.com");
    // busy: the hour's quota spent.
    for (let i = 1; i < JOIN_PER_HOUR; i++) await post(`h${i}@example.com`);
    expect((await post("taken@example.com")).headers.get("location")).toBe("/join?error=busy");
    expect((await post("new1@example.com")).headers.get("location")).toBe("/join?error=busy");
    // waiting: the queue at its cap.
    vi.setSystemTime(start + 2 * HOUR);
    for (let i = JOIN_PER_HOUR; i < JOIN_PENDING_CAP; i++) await post(`h${i}@example.com`);
    expect(Number((await q("SELECT count(*) AS n FROM requests WHERE status = 'pending'"))[0].n)).toBe(JOIN_PENDING_CAP);
    expect((await post("taken@example.com")).headers.get("location")).toBe("/join?error=waiting");
    expect((await post("new2@example.com")).headers.get("location")).toBe("/join?error=waiting");
    // full: six places held (SEATS 6 since 71775).
    for (const u of ["bbbbbbbbbbbb", "cccccccccccc", "dddddddddddd", "eeeeeeeeeeee", "ffffffffffff"]) await seedUser(db.raw(), { uid: u, status: "active" });
    expect((await post("taken@example.com")).headers.get("location")).toBe("/join?error=full");
    expect((await post("new3@example.com")).headers.get("location")).toBe("/join?error=full");
  });

  it("only the deployment's secret tells a decoy from a request's cookie", async () => {
    await post("x@example.com");
    const decoy = cookieOf(await post("x@example.com"))!;
    expect(isDecoyRequestCookie(decoy)).toBe(true);
    expect(isDecoyRequestCookie(decoy, "another-secret")).toBe(false);
    for (let i = 0; i < 50; i++) {
      const id = Array.from(randomBytes(12), (b) => "abcdefghijklmnopqrstuvwxyz234567"[b & 31]).join("");
      expect(isDecoyRequestCookie(signRequestCookie(id, Date.now(), SECRET))).toBe(false);
    }
    // After a rotation the decoy is no cookie at all: back from Spotify's 403, / shows the form.
    vi.stubEnv("AUTH_SECRET", "rotated-secret-0123456789abcdef");
    expect(await joinPage(decoy, { from: "spotify" })).toContain('action="/api/join"');
  });

  it("two answers in the same second differ for taken addresses as they do for new ones", async () => {
    // A decoy keyed on its expiry alone would repeat within a second: a script posting a taken address
    // it knows and the one it probes, in the same second, would see the same id twice only for a taken one.
    vi.useFakeTimers({ toFake: ["Date"] });
    await post("known@example.com");
    await post("probed@example.com");
    const ids = [];
    for (const email of ["known@example.com", "probed@example.com", "known@example.com"]) {
      ids.push(verifyRequestCookie(cookieOf(await post(email)), Date.now()));
    }
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) expect(id).toMatch(/^[a-z2-7]{12}$/);
  });
});
