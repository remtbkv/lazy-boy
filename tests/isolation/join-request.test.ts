// The request form's storage (RULINGS Oct 15 12:46 PM; PLAN.md §12.1): a friend's first visit
// leaves an e-mail (required, the one on their Spotify account) and a name (optional, a filler
// when blank), having been shown the privacy policy and terms and accepted them. A stranger must
// not be able to fill it: the door is shut under SIGNUPS=owner, the open requests are capped, the
// form takes a few requests an hour app-wide, and it closes once six people hold places. It never
// creates a database or calls anything outside the app database.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createJoinRequest, JOIN_PENDING_CAP, JOIN_PER_HOUR, SEATS, seatsHeld } from "@/lib/app-db";
import { TERMS_VERSION } from "@/lib/terms";
import { appTokenStore } from "@/lib/token-store-app";
import { freshAppDb, seedUser } from "./harness";

const NOW = Date.now();
const HOUR = 3_600_000;
let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number> = {}) => (await db.raw().execute({ sql, args })).rows;
const ask = (email: string, o: { name?: string; agreed?: boolean; now?: number } = {}) =>
  createJoinRequest({ email, name: o.name ?? "", agreed: o.agreed ?? true, now: o.now ?? NOW });

beforeEach(async () => {
  db = freshAppDb();
  vi.stubEnv("TOKEN_KEYS", `v1:${randomBytes(32).toString("base64")}`);
  vi.stubEnv("SIGNUPS", "invite");
  await appTokenStore().get("aaaaaaaaaaaa" as never);
  await seedUser(db.raw(), { uid: "aaaaaaaaaaaa", status: "active", admin: true });
});
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("the request form's storage", () => {
  it("stores the e-mail (trimmed, lower case), the name or a filler, the terms accepted, as pending", async () => {
    const a = await ask("  Friend.One@Example.COM ", { name: "  Sam  " });
    const b = await ask("two@example.com");
    expect(a.ok && b.ok).toBe(true);
    const rows = await q("SELECT id, email, name, status, created_at, terms_version, uid FROM requests ORDER BY email");
    expect(rows.map((r) => [r.email, r.name, r.status, r.terms_version, r.uid])).toEqual([
      ["friend.one@example.com", "Sam", "pending", TERMS_VERSION, null],
      ["two@example.com", "A friend", "pending", TERMS_VERSION, null],
    ]);
    expect(rows.every((r) => /^[a-z2-7]{12}$/.test(String(r.id)) && r.created_at === NOW)).toBe(true);
  });

  it("is shut under SIGNUPS=owner (or unset), so nothing is stored before the door opens", async () => {
    for (const mode of ["", "owner"]) {
      vi.stubEnv("SIGNUPS", mode);
      expect(await ask("x@example.com")).toEqual({ ok: false, reason: "closed" });
    }
    expect(await q("SELECT count(*) AS n FROM requests")).toEqual([{ n: 0 }]);
  });

  it("refuses without the terms accepted, a malformed e-mail, or an over-long field", async () => {
    expect(await ask("x@example.com", { agreed: false })).toEqual({ ok: false, reason: "terms" });
    for (const bad of ["", "nope", "a@b", "a b@c.d", `${"x".repeat(250)}@example.com`]) {
      expect(await ask(bad), bad).toEqual({ ok: false, reason: "email" });
    }
    expect(await ask("x@example.com", { name: "n".repeat(81) })).toEqual({ ok: false, reason: "name" });
    expect(await q("SELECT count(*) AS n FROM requests")).toEqual([{ n: 0 }]);
  });

  it("refuses an e-mail carrying control or format characters, and strips them from the name", async () => {
    // Lane 09's review: both fields reach Rem's terminal through `invite.mjs --list`, so a
    // stranger's escape sequence (ESC, the C1 CSI, a bidi override) must not be stored.
    for (const bad of ["a\u001b]0;x\u0007@example.com", "a\u009b2J@example.com", "a\u202e@example.com", "a\u0000@example.com"]) {
      expect(await ask(bad), JSON.stringify(bad)).toEqual({ ok: false, reason: "email" });
    }
    expect((await ask("x@example.com", { name: "Sam\u001b[2J\u009b1m\u202e\u2028" })).ok).toBe(true);
    expect(await q("SELECT email, name FROM requests")).toEqual([{ email: "x@example.com", name: "Sam[2J1m" }]);
  });

  it("a second request for an open address stores nothing and hands back no request", async () => {
    expect((await ask("x@example.com")).ok).toBe(true);
    expect(await ask("X@example.com")).toEqual({ ok: false, reason: "duplicate" });
    expect(await q("SELECT count(*) AS n FROM requests")).toEqual([{ n: 1 }]);
  });

  it(`takes at most ${JOIN_PER_HOUR} requests an hour app-wide`, async () => {
    for (let i = 0; i < JOIN_PER_HOUR; i++) expect((await ask(`p${i}@example.com`, { now: NOW + i })).ok).toBe(true);
    expect(await ask("late@example.com", { now: NOW + 100 })).toEqual({ ok: false, reason: "busy" });
    expect((await ask("late@example.com", { now: NOW + HOUR + 1 })).ok).toBe(true);
  });

  it(`holds at most ${JOIN_PENDING_CAP} open requests, whatever the hour`, async () => {
    for (let i = 0; i < JOIN_PENDING_CAP; i++) {
      expect((await ask(`p${i}@example.com`, { now: NOW + i * HOUR })).ok, String(i)).toBe(true);
    }
    // Its own reason: with places still free, "full" would contradict /join's "1 of 6 spots taken".
    expect(await ask("one-more@example.com", { now: NOW + 99 * HOUR })).toEqual({ ok: false, reason: "waiting" });
    expect(await q("SELECT count(*) AS n FROM requests")).toEqual([{ n: JOIN_PENDING_CAP }]);
  });

  // Lane 71775: six places, Rem and five friends (User Management's five, the owner not counted).
  it(`closes once ${SEATS} people hold places (Rem and five friends, Spotify's User Management cap)`, async () => {
    expect(SEATS).toBe(6); // the owner plus five others (lane 71794, 71779 C7)
    for (const [i, status] of ["active", "invited", "needs_reconnect", "disabled", "provisioning"].entries()) {
      await seedUser(db.raw(), { uid: `${"bcdef"[i]}`.repeat(12), status });
    }
    expect(await ask("x@example.com")).toEqual({ ok: false, reason: "full" });
    await q("UPDATE users SET status = 'deleted' WHERE uid = 'bbbbbbbbbbbb'");
    expect((await ask("x@example.com")).ok).toBe(true);
  });

  it("counts the places held for /join's counter by the same rule that closes the form", async () => {
    expect(await seatsHeld()).toBe(1);
    expect((await ask("x@example.com")).ok).toBe(true);
    expect(await seatsHeld()).toBe(1); // a pending request holds no place
    for (const [i, status] of ["active", "invited", "needs_reconnect", "disabled", "provisioning"].entries()) {
      await seedUser(db.raw(), { uid: `${"bcdef"[i]}`.repeat(12), status });
    }
    expect(await seatsHeld()).toBe(SEATS);
    expect(await ask("y@example.com")).toEqual({ ok: false, reason: "full" });
    await q("UPDATE users SET status = 'deleted' WHERE uid = 'bbbbbbbbbbbb'");
    expect(await seatsHeld()).toBe(SEATS - 1);
    expect((await ask("y@example.com")).ok).toBe(true);
  });

  it("never calls out of the app database: no fetch, so no database is created", async () => {
    const spy = vi.fn(async () => new Response("no"));
    vi.stubGlobal("fetch", spy);
    expect((await ask("x@example.com")).ok).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });
});
