// Lane 71724: SIGNUPS (PLAN.md §12.1; identity.ts signupsMode). The brief names three modes, owner, invite and
// closed; the code has two: `invite`, and `owner` for every other value (unset, "closed", a typo, a stray space),
// which refuses every row but the admin's. Each entry point the sign-up surface touches is asked in each mode:
// POST /api/join, /join (with and without a request cookie), GET /api/join/link, the signIn callback's decision
// and the jwt callback's row, the identity read every request makes, and the tick's claim. Then: nothing but the
// environment variable moves a deployment between the modes. Each `it` is one check; a red one is a finding
// (REPORT.md in the lane folder).
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claimDueUsers, createJoinRequest } from "@/lib/app-db";
import { signupsMode } from "@/lib/identity";
import { readIdentity, resolveSignIn, signedInUser } from "@/lib/identity-read";
import { joinTokenHash, REQUEST_COOKIE, signRequestCookie } from "@/lib/request-cookie";
import { appTokenStore } from "@/lib/token-store-app";
import { ctx, resetContext } from "./isolation/authz-context";
import { freshAppDb, seedApprovedInvite, seedUser } from "./isolation/harness";
import { copy, html as escaped } from "./copy-text";

vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));
vi.mock("next/headers", async () => (await import("./isolation/authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./isolation/authz-context")).nextServerMock(await orig()));

const ADMIN = "aaaaaaaaaaaa";
const FRIEND = "bbbbbbbbbbbb";
const INVITEE = "xxxxxxxxxxxx";
const SECRET = "lane71724-auth-secret-0123456789abcdef";
const NOW = Date.now();
// Every value a deployment's SIGNUPS might hold, and the mode the code must read from it.
const VALUES: [string | undefined, "owner" | "invite"][] = [
  [undefined, "owner"],
  ["", "owner"],
  ["owner", "owner"],
  ["closed", "owner"],
  ["Invite", "owner"],
  ["INVITE", "owner"],
  [" invite", "owner"],
  ["invite\n", "owner"],
  ["invite,owner", "owner"],
  ["invite", "invite"],
];
let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number> = {}) => (await db.raw().execute({ sql, args })).rows;
const setMode = (v: string | undefined) => (v === undefined ? vi.stubEnv("SIGNUPS", undefined as unknown as string) : vi.stubEnv("SIGNUPS", v));

beforeEach(async () => {
  db = freshAppDb();
  resetContext();
  vi.stubEnv("TOKEN_KEYS", `v1:${randomBytes(32).toString("base64")}`);
  vi.stubEnv("AUTH_SECRET", SECRET);
  vi.stubEnv("SIGNUPS", "invite");
  vi.spyOn(console, "error").mockImplementation(() => {});
  await appTokenStore().get(ADMIN as never);
  await seedUser(db.raw(), { uid: ADMIN, status: "active", admin: true, accountId: "acct-rem", spotifyId: "rem" });
  await seedUser(db.raw(), { uid: FRIEND, status: "active", accountId: "acct-b", spotifyId: "sp-b" });
});
afterEach(() => {
  db.close();
  resetContext();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function approvedRequest(email = "x@example.com"): Promise<{ rid: string; token: string }> {
  const r = await createJoinRequest({ email, name: "", agreed: true, now: NOW });
  if (!r.ok) throw new Error(r.reason);
  await seedApprovedInvite(db.raw(), { rid: r.id, uid: INVITEE, invitedAt: NOW - 1000 });
  const token = randomBytes(32).toString("base64url");
  await q("UPDATE requests SET join_hash = :h WHERE id = :r", { h: joinTokenHash(token), r: r.id });
  return { rid: r.id, token };
}
// Lane 72094: "/" holds the request form and the request's state (/join only redirects there), so the
// mode checks below read "/": its page, or where it redirects.
async function home(search: Record<string, string> = {}): Promise<{ to: string } | { html: string }> {
  const mod = await import("@/app/page");
  try {
    return { html: renderToStaticMarkup(await mod.default({ searchParams: Promise.resolve(search) })) };
  } catch (e) {
    const digest = String((e as { digest?: unknown })?.digest);
    if (!digest.startsWith("NEXT_REDIRECT")) throw e;
    return { to: digest.split(";")[2] };
  }
}

describe("3. SIGNUPS: which mode each value reads as", () => {
  it("only the exact value 'invite' opens sign-up; unset, 'closed', other cases and padded values are owner", () => {
    for (const [v, mode] of VALUES) {
      setMode(v);
      expect(signupsMode(), JSON.stringify(v)).toBe(mode);
    }
  });
});

describe("3. each entry point in each mode", () => {
  it("POST /api/join: stores under invite; under every other value answers closed and stores nothing", async () => {
    const { POST } = await import("@/app/api/join/route");
    let i = 0;
    for (const [v, mode] of VALUES) {
      setMode(v);
      const before = Number((await q("SELECT count(*) AS n FROM requests"))[0].n);
      const r = await POST(
        new Request("https://lazy.example/api/join", {
          method: "POST",
          body: `email=m${i++}%40example.com&agree=on`,
          headers: { "content-type": "application/x-www-form-urlencoded" },
        }),
      );
      const after = Number((await q("SELECT count(*) AS n FROM requests"))[0].n);
      expect([r.headers.get("location"), after - before], JSON.stringify(v)).toEqual(mode === "invite" ? ["/join", 1] : ["/join?error=closed", 0]);
    }
  });

  it("/ back from Spotify's 403 without a cookie: the form under invite; on to /home and no form under every other value", async () => {
    for (const [v, mode] of VALUES) {
      setMode(v);
      const out = await home({ from: "spotify" });
      if (mode === "invite") expect("html" in out && out.html.includes('action="/api/join"'), JSON.stringify(v)).toBe(true);
      else expect(out, JSON.stringify(v)).toEqual({ to: "/home" });
    }
  });

  // Was pinned red (it.fails) by lane 71721 until lane 71760's F4 landed (lane 71758).
  it("/ with an approved request's cookie under owner: no Connect form, on to /home (PHASE4A.md §2 item 1)", async () => {
    const { rid } = await approvedRequest();
    ctx.cookies.set(REQUEST_COOKIE, signRequestCookie(rid, NOW));
    setMode("invite");
    const open = await home();
    expect("html" in open && open.html.includes(escaped(copy("T24")))).toBe(true); // the approved screen's sign-in
    setMode("owner");
    expect(await home(), "under SIGNUPS=owner / still offers Connect Spotify").toEqual({ to: "/home" });
  });

  it("GET /api/join/link: sets the request cookie in either mode (recorded: the claim, not the link, is where owner refuses)", async () => {
    const { token } = await approvedRequest();
    const { GET } = await import("@/app/api/join/link/route");
    for (const v of ["owner", "invite"]) {
      setMode(v);
      const r = await GET(new Request(`https://lazy.example/api/join/link?t=${token}`));
      expect(r.headers.get("location"), v).toBe("/join");
      expect(r.headers.get("set-cookie") ?? "", v).toMatch(/^lb-request=/);
    }
  });

  it("the signIn callback's decision: under owner a friend, an invitee with a cookie and an existing friend are refused before any write; the admin is allowed in every mode", async () => {
    const { rid } = await approvedRequest();
    for (const [v, mode] of VALUES) {
      setMode(v);
      const snap = JSON.stringify(await q("SELECT uid, account_id, status FROM users ORDER BY uid"));
      const admin = await resolveSignIn({ id: "rem", account_id: "acct-rem" }, NOW);
      expect(admin.kind, `admin ${JSON.stringify(v)}`).toBe("allowed");
      const friend = await resolveSignIn({ id: "sp-b", account_id: "acct-b" }, NOW);
      expect(friend.kind, `friend ${JSON.stringify(v)}`).toBe(mode === "invite" ? "allowed" : "refused");
      if (mode === "owner") {
        expect(await resolveSignIn({ id: "sp-x", account_id: "acct-x" }, NOW, rid), `invitee ${JSON.stringify(v)}`).toEqual({ kind: "refused", code: "AccessDenied" });
        expect(JSON.stringify(await q("SELECT uid, account_id, status FROM users ORDER BY uid")), `no write ${JSON.stringify(v)}`).toBe(snap);
        expect(await signedInUser({ id: "sp-b", account_id: "acct-b" }), `jwt row ${JSON.stringify(v)}`).toBeNull();
      }
    }
    setMode("invite");
    expect((await resolveSignIn({ id: "sp-x", account_id: "acct-x" }, NOW, rid)).kind).toBe("allowed");
    expect((await signedInUser({ id: "sp-x", account_id: "acct-x" }))?.uid).toBe(INVITEE);
  });

  it("the identity read: a friend's live cookie claims are refused as 'signups' under every value but invite; the admin's are allowed", async () => {
    const claims = (uid: string) => ({ uid, ep: 0, auth_time: Math.floor(NOW / 1000) });
    for (const [v, mode] of VALUES) {
      setMode(v);
      expect((await readIdentity(claims(ADMIN), NOW)).kind, `admin ${JSON.stringify(v)}`).toBe("allowed");
      expect(await readIdentity(claims(FRIEND), NOW), `friend ${JSON.stringify(v)}`).toEqual(
        mode === "invite" ? { kind: "allowed", uid: FRIEND, admin: false } : { kind: "refused", reason: "signups" },
      );
    }
  });

  it("the tick's claim, with the mode its production wiring reads: under owner it gives the friend no queue row and no lease", async () => {
    const { liveTickDeps } = await import("@/lib/sync/tick-deps");
    let t = 0;
    for (const [v, mode] of VALUES) {
      setMode(v);
      await q("DELETE FROM sync_state");
      const signups = liveTickDeps().config.signups;
      expect(signups, JSON.stringify(v)).toBe(mode);
      const claim = await claimDueUsers({ tick: `t${t++}`, now: NOW + t, signups });
      const leased = claim.users.map((u) => u.uid).sort();
      expect(leased, JSON.stringify(v)).toEqual(mode === "invite" ? [ADMIN, FRIEND] : [ADMIN]);
      const queued = (await q("SELECT uid FROM sync_state ORDER BY uid")).map((r) => r.uid);
      expect(queued, JSON.stringify(v)).toEqual(mode === "invite" ? [ADMIN, FRIEND] : [ADMIN]);
    }
  });
});

describe("3. the environment variable is the only way between the modes", () => {
  it("no app_meta key, request header or cookie opens sign-up while SIGNUPS is owner", async () => {
    setMode("owner");
    for (const key of ["signups", "SIGNUPS", "signups_mode", "budget_mode"]) {
      await q("INSERT OR REPLACE INTO app_meta (key, value) VALUES (:k, 'invite')", { k: key });
    }
    ctx.headers = { "x-signups": "invite", signups: "invite" };
    ctx.cookies.set("SIGNUPS", "invite");
    ctx.cookies.set("signups", "invite");
    expect(signupsMode()).toBe("owner");
    expect(await createJoinRequest({ email: "m@example.com", name: "", agreed: true, now: NOW })).toEqual({ ok: false, reason: "closed" });
    expect(await home({ from: "spotify" })).toEqual({ to: "/home" });
    expect((await resolveSignIn({ id: "sp-b", account_id: "acct-b" }, NOW)).kind).toBe("refused");
  });

  it("src/ reads process.env.SIGNUPS in identity.ts alone, writes it nowhere, and passes the tick no literal mode", () => {
    const root = path.resolve(__dirname, "../src");
    const files: string[] = [];
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        const p = path.join(d, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx|mjs|js)$/.test(f)) files.push(p);
      }
    };
    walk(root);
    const readers: string[] = [];
    const writers: string[] = [];
    const literals: string[] = [];
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      const rel = path.relative(root, f);
      if (/process\.env\.SIGNUPS|process\.env\[\s*["'`]SIGNUPS/.test(src)) readers.push(rel);
      if (/process\.env\.SIGNUPS\s*=[^=]|process\.env\[\s*["'`]SIGNUPS["'`]\s*\]\s*=[^=]|delete\s+process\.env\.SIGNUPS/.test(src)) writers.push(rel);
      // A value, not a type annotation (`signups: "owner" | "invite"`).
      if (/signups:\s*["'`](invite|owner)["'`]\s*[,})\n]/.test(src)) literals.push(rel);
    }
    expect(readers).toEqual(["lib/identity.ts"]);
    expect(writers).toEqual([]);
    expect(literals).toEqual([]);
  });

  it("flipping the variable takes effect at the next request with no other change: owner -> invite -> owner", async () => {
    const claims = { uid: FRIEND, ep: 0, auth_time: Math.floor(NOW / 1000) };
    setMode("owner");
    expect((await readIdentity(claims, NOW)).kind).toBe("refused");
    setMode("invite");
    expect((await readIdentity(claims, NOW)).kind).toBe("allowed");
    setMode("owner");
    expect((await readIdentity(claims, NOW)).kind).toBe("refused");
  });
});
