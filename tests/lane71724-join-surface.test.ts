// Lane 71724: the sign-up surface a stranger reaches before SIGNUPS=invite (PLAN.md §12.1; RULINGS Oct 15
// 12:46 PM). POST /api/join, GET /api/join/link and the request cookie, attacked: request spam, oversized and
// odd input, duplicate requests, a forged or re-pointed cookie, a cross-site form post, and an open redirect
// through any parameter. Each `it` is one check; a red one is a finding (REPORT.md in the lane folder).
//
// Harness: tests/isolation/join-routes.test.ts's (a fresh app database file per test, the route handlers called
// directly, the authz context standing in for next/headers). No real store, Spotify, Turso or Vercel.
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JOIN_PENDING_CAP, JOIN_PER_HOUR } from "@/lib/app-db";
import { joinTokenHash, REQUEST_COOKIE, REQUEST_COOKIE_TTL_S, signRequestCookie, verifyRequestCookie } from "@/lib/request-cookie";
import { appTokenStore } from "@/lib/token-store-app";
import { freshAppDb, seedApprovedInvite, seedUser } from "./isolation/harness";
import { copy, html as escaped } from "./copy-text";

vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));
vi.mock("next/headers", async () => (await import("./isolation/authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./isolation/authz-context")).nextServerMock(await orig()));

const SECRET = "lane71724-auth-secret-0123456789abcdef";
const HOUR = 3_600_000;
let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number> = {}) => (await db.raw().execute({ sql, args })).rows;
const count = async (sql = "SELECT count(*) AS n FROM requests") => Number((await q(sql))[0].n);

beforeEach(async () => {
  db = freshAppDb();
  vi.stubEnv("TOKEN_KEYS", `v1:${randomBytes(32).toString("base64")}`);
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("AUTH_SECRET", SECRET);
  vi.spyOn(console, "error").mockImplementation(() => {});
  await appTokenStore().get("aaaaaaaaaaaa" as never);
  await seedUser(db.raw(), { uid: "aaaaaaaaaaaa", status: "active", admin: true });
});
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const form = (email: string, extra = "&agree=on") => `email=${encodeURIComponent(email)}${extra}`;
async function post(body: BodyInit, headers: Record<string, string> = {}, url = "https://lazy.example/api/join") {
  const { POST } = await import("@/app/api/join/route");
  return POST(
    new Request(url, {
      method: "POST",
      body,
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
      // A stream body needs the duplex flag in Node's fetch.
      ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
    } as RequestInit),
  );
}
async function link(query: string) {
  const { GET } = await import("@/app/api/join/link/route");
  return GET(new Request(`https://lazy.example/api/join/link?${query}`));
}
const cookieOf = (r: Response) => {
  const c = r.headers.get("set-cookie");
  return c ? c.split(";")[0].slice(REQUEST_COOKIE.length + 1) : null;
};

describe("1a. request spam", () => {
  it("a flood from many addresses and IPs stores at most JOIN_PER_HOUR an hour and never more than JOIN_PENDING_CAP rows, over 30 days", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    let accepted = 0;
    for (let h = 0; h < 30 * 24; h += 6) {
      vi.setSystemTime(start + h * HOUR);
      let thisHour = 0;
      for (let i = 0; i < 20; i++) {
        const r = await post(form(`spam-${h}-${i}@example.com`), { "x-forwarded-for": `203.0.113.${i}` });
        if (r.headers.get("set-cookie")) thisHour++;
      }
      expect(thisHour, `hour ${h}`).toBeLessThanOrEqual(JOIN_PER_HOUR);
      accepted += thisHour;
      expect(await count(), `hour ${h}`).toBeLessThanOrEqual(JOIN_PENDING_CAP);
    }
    expect(accepted).toBe(JOIN_PENDING_CAP);
    // Nothing else a stranger reaches grows: no users row, token, queue row, event or meta key.
    expect(await count("SELECT count(*) AS n FROM users")).toBe(1);
    expect(await count("SELECT count(*) AS n FROM events")).toBe(0);
    expect(await count("SELECT count(*) AS n FROM user_tokens")).toBe(0);
    expect(await count("SELECT count(*) AS n FROM sync_state")).toBe(0);
  });

  // Was pinned red (it.fails) by lane 71721 until lane 71760's F2 landed (lane 71758).
  it("one client's burst does not lock a friend on another IP out of the form (no per-client cap)", async () => {
    // A stranger at one address posts eight requests with eight made-up e-mails, spread over two hours so the
    // app-wide hourly window does not stop them. A friend then asks from their own address.
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    for (let i = 0; i < JOIN_PENDING_CAP; i++) {
      vi.setSystemTime(start + (i < JOIN_PER_HOUR ? 0 : HOUR + 1));
      await post(form(`junk${i}@example.com`), { "x-forwarded-for": "198.51.100.7" });
    }
    vi.setSystemTime(start + 3 * HOUR);
    const friend = await post(form("real.friend@example.com"), { "x-forwarded-for": "192.0.2.44" });
    expect(friend.headers.get("location"), "the friend's request is refused while one client holds every slot").toBe("/join");
  });
});

describe("1b. oversized and odd input", () => {
  it("a Content-Length over 4 KB, a body over 4 KB under a lying Content-Length, and a chunked body over 4 KB store nothing", async () => {
    const big = form("x@example.com", `&agree=on&name=${"n".repeat(5_000)}`);
    expect((await post(big, { "content-length": String(big.length) })).headers.get("set-cookie")).toBeNull();
    expect((await post(big, { "content-length": "10" })).headers.get("set-cookie")).toBeNull();
    const chunks = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < 256; i++) c.enqueue(new TextEncoder().encode(i === 0 ? "email=y%40example.com&agree=on&name=" : "n".repeat(4_096)));
        c.close();
      },
    });
    const r = await post(chunks);
    expect(r.status).toBe(303);
    expect(r.headers.get("set-cookie")).toBeNull();
    expect(await count()).toBe(0);
  });

  it("a body of exactly 4,096 characters is parsed; the field caps then refuse an 81-character name and a 255-character e-mail", async () => {
    const name81 = form("x@example.com", `&agree=on&name=${"n".repeat(81)}`);
    expect((await post(name81)).headers.get("location")).toBe("/join?error=name");
    const email255 = form(`${"e".repeat(243)}@example.com`);
    expect((await post(email255)).headers.get("location")).toBe("/join?error=email");
    const pad = 4_096 - form("ok@example.com").length - "&pad=".length;
    const exact = `${form("ok@example.com")}&pad=${"p".repeat(pad)}`;
    expect(exact.length).toBe(4_096);
    expect((await post(exact)).headers.get("location")).toBe("/join");
    expect(await count()).toBe(1);
  });

  it("a repeated field takes the first value only; agree must be exactly 'on'; SQL and markup are stored as text", async () => {
    for (const v of ["true", "1", "yes", "ON", ""]) {
      expect((await post(form("x@example.com", `&agree=${v}`))).headers.get("location"), v).toBe("/join?error=terms");
    }
    const r = await post(`email=a%40example.com&email=b%40example.com&agree=on&name=${encodeURIComponent("'); DROP TABLE users;-- <script>")}`);
    expect(r.headers.get("location")).toBe("/join");
    expect(await q("SELECT email, name FROM requests")).toEqual([{ email: "a@example.com", name: "'); DROP TABLE users;-- <script>" }]);
    expect(await count("SELECT count(*) AS n FROM users")).toBe(1);
  });

  it("a non-form content type stores nothing it cannot read as the form", async () => {
    const r = await post(JSON.stringify({ email: "x@example.com", agree: "on" }), { "content-type": "application/json" });
    expect(r.headers.get("set-cookie")).toBeNull();
    expect(await count()).toBe(0);
  });
});

describe("1c. duplicate requests", () => {
  it("ten concurrent posts for one address (case and space variants) store one row and hand out one cookie", async () => {
    // Lane 71760 amended this check for F3: the nine posts that find the address taken are answered as a stored
    // request is, a decoy cookie included, so counting Set-Cookie headers would count the decoys. One cookie for
    // the stored request is what this check pins (app-schema.ts: "a resubmission cannot hand out a second cookie
    // for it"), and every other cookie names no request.
    const variants = ["dup@example.com", "DUP@example.com", " dup@example.com", "Dup@Example.Com "];
    const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => post(form(variants[i % variants.length]))));
    expect(await count()).toBe(1);
    const [{ id }] = await q("SELECT id FROM requests");
    const named = rs.map((r) => verifyRequestCookie(cookieOf(r), Date.now()));
    expect(named.filter((x) => x === id).length).toBe(1);
    expect(await q("SELECT id FROM requests WHERE id IN (SELECT value FROM json_each(:ids))", { ids: JSON.stringify(named) })).toEqual([{ id }]);
  });

  // Was pinned red (it.fails) by lane 71721 until lane 71760's F3 landed (lane 71758).
  it("an address's open request is not disclosed to a stranger who types that address", async () => {
    // A friend asked. A stranger who knows their e-mail posts it: the answer must not differ from what any new
    // address gets, or the form tells anyone whether that person asked to join Lazy Boy.
    await post(form("friend@example.com"));
    const probe = await post(form("friend@example.com"), { "x-forwarded-for": "203.0.113.9" });
    const fresh = await post(form("nobody-asked@example.com"), { "x-forwarded-for": "203.0.113.9" });
    expect(probe.headers.get("location"), "the answer for an address with an open request").toBe(fresh.headers.get("location"));
  });

  it("requests carry no Spotify id, so one account claims at most one invite: a second approved request's cookie signs it in as its own row", async () => {
    const { resolveSignIn } = await import("@/lib/identity-read");
    const r1 = cookieOf(await post(form("one@example.com")));
    const r2 = cookieOf(await post(form("two@example.com")));
    const rid1 = verifyRequestCookie(r1, Date.now())!;
    const rid2 = verifyRequestCookie(r2, Date.now())!;
    await seedApprovedInvite(db.raw(), { rid: rid1, uid: "xxxxxxxxxxxx", invitedAt: Date.now() - 1000 });
    await seedApprovedInvite(db.raw(), { rid: rid2, uid: "yyyyyyyyyyyy", invitedAt: Date.now() - 1000 });
    const a = await resolveSignIn({ id: "sp-1", account_id: "acct-1" }, Date.now(), rid1);
    const b = await resolveSignIn({ id: "sp-1", account_id: "acct-1" }, Date.now(), rid2);
    expect(a.kind === "allowed" && a.user.uid).toBe("xxxxxxxxxxxx");
    expect(b.kind === "allowed" && b.user.uid).toBe("xxxxxxxxxxxx");
    expect(await q("SELECT status, account_id FROM users WHERE uid = 'yyyyyyyyyyyy'")).toEqual([{ status: "invited", account_id: null }]);
  });
});

describe("1d. request-cookie forgery", () => {
  it("a cookie made without AUTH_SECRET, re-pointed, extended, expired, truncated or in another shape names no request", async () => {
    const now = Date.now();
    const good = signRequestCookie("abcdefghijkl", now, SECRET);
    expect(verifyRequestCookie(good, now, SECRET)).toBe("abcdefghijkl");
    const [v, id, exp, mac] = good.split(".");
    const cases: Record<string, string> = {
      "other secret": signRequestCookie("abcdefghijkl", now, "attacker-guess"),
      "re-pointed id": `${v}.mnopqrstuvwx.${exp}.${mac}`,
      extended: `${v}.${id}.${Number(exp) + 86_400}.${mac}`,
      "v2 prefix": `v2.${id}.${exp}.${mac}`,
      "no mac": `${v}.${id}.${exp}`,
      "empty mac": `${v}.${id}.${exp}.`,
      "extra segment": `${good}.x`,
      "mac of another cookie": `${v}.${id}.${exp}.${signRequestCookie("mnopqrstuvwx", now, SECRET).split(".")[3]}`,
      "upper-case id": `${v}.${id.toUpperCase()}.${exp}.${mac}`,
      "padded mac": `${good}=`,
      "the Auth.js session cookie's shape": "eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2Q0JDLUhTNTEyIn0..x.y.z",
    };
    for (const [why, value] of Object.entries(cases)) expect(verifyRequestCookie(value, now, SECRET), why).toBeNull();
    expect(verifyRequestCookie(good, now + (REQUEST_COOKIE_TTL_S + 1) * 1000, SECRET), "expired").toBeNull();
    expect(verifyRequestCookie(good, now, ""), "unset AUTH_SECRET").toBeNull();
    expect(verifyRequestCookie(good, now, "rotated-secret"), "after an AUTH_SECRET rotation").toBeNull();
  });

  // Lane 72094: "/" shows what /join showed (/join only redirects there now).
  it("/ with a forged cookie for a real approved request shows nothing about it", async () => {
    const rid = verifyRequestCookie(cookieOf(await post(form("x@example.com"))), Date.now())!;
    await seedApprovedInvite(db.raw(), { rid, uid: "xxxxxxxxxxxx", invitedAt: Date.now() - 1000 });
    const { ctx, resetContext } = await import("./isolation/authz-context");
    resetContext();
    ctx.cookies.set(REQUEST_COOKIE, signRequestCookie(rid, Date.now(), "attacker-guess"));
    const { renderToStaticMarkup } = await import("react-dom/server");
    const root = (await import("@/app/page")).default;
    // The forged cookie counts for nothing: on to /home as for any browser, nothing read.
    const to = await root({ searchParams: Promise.resolve({}) }).then(
      () => null,
      (e: unknown) => String((e as { digest?: unknown }).digest).split(";")[2],
    );
    expect(to).toBe("/home");
    // Back from Spotify's 403 with it: the form, never the approved screen's Connect Spotify.
    const html = renderToStaticMarkup(await root({ searchParams: Promise.resolve({ from: "spotify" }) }));
    expect(html).not.toContain(escaped(copy("T24")));
    expect(html).toContain('action="/api/join"');
    resetContext();
  });

  it("the terms are agreed by the form only: no cookie is set unless agree=on, and the claim copies the version the request accepted", async () => {
    expect((await post(form("x@example.com", ""))).headers.get("set-cookie")).toBeNull();
    const rid = verifyRequestCookie(cookieOf(await post(form("x@example.com"))), Date.now())!;
    await seedApprovedInvite(db.raw(), { rid, uid: "xxxxxxxxxxxx", invitedAt: Date.now() - 1000 });
    const { resolveSignIn } = await import("@/lib/identity-read");
    const { TERMS_VERSION } = await import("@/lib/terms");
    expect((await resolveSignIn({ id: "sp-x", account_id: "acct-x" }, Date.now(), rid)).kind).toBe("allowed");
    expect((await q("SELECT terms_version FROM users WHERE uid = 'xxxxxxxxxxxx'"))[0].terms_version).toBe(TERMS_VERSION);
  });
});

describe("1e. CSRF", () => {
  it("a cross-site form post stores no request and sets no cookie", async () => {
    // The page at https://evil.example auto-submits a form to /api/join from the victim's browser. Next's
    // server-action origin check does not cover a route handler. The answer's Set-Cookie (SameSite=Lax is set on
    // a top-level navigation) replaces whatever request cookie the victim held, e.g. a friend's own.
    const r = await post(form("attacker@evil.example"), {
      origin: "https://evil.example",
      "sec-fetch-site": "cross-site",
      referer: "https://evil.example/",
    });
    expect(r.headers.get("set-cookie"), "a cross-site post sets the request cookie").toBeNull();
    expect(await count(), "a cross-site post stores a request").toBe(0);
  });

  // Lane 71721: a browser that sends no Sec-Fetch-Site is judged by Origin against the host it posted to; the
  // form's own posts still land.
  it("without Sec-Fetch-Site, another Origin is refused; the form's own posts store", async () => {
    const cross: Record<string, string>[] = [{ origin: "https://evil.example" }, { origin: "null" }, { "sec-fetch-site": "same-site" }];
    for (const h of cross) {
      const r = await post(form("attacker@evil.example"), h);
      expect(r.headers.get("set-cookie"), JSON.stringify(h)).toBeNull();
    }
    expect(await count()).toBe(0);
    const own: Record<string, string>[] = [
      { origin: "https://lazy.example", "sec-fetch-site": "same-origin" },
      { origin: "https://lazy.example" },
      { origin: "https://lazy.example", host: "lazy.example" },
      {},
    ];
    for (const [i, h] of own.entries()) {
      const r = await post(form(`friend${i}@example.com`), h);
      expect(r.headers.get("location"), JSON.stringify(h)).toBe("/join");
    }
    expect(await count()).toBe(own.length);
  });
});

describe("1f. open redirect", () => {
  it("POST /api/join answers only /join, whatever next, callbackUrl, redirect or a Host header say", async () => {
    const params = "&next=https%3A%2F%2Fevil.example&callbackUrl=https%3A%2F%2Fevil.example&redirect=%2F%2Fevil.example&returnTo=%2F%5Cevil.example";
    for (const body of [form("x@example.com", `&agree=on${params}`), form("y@example.com", params)]) {
      const r = await post(body, { host: "evil.example", "x-forwarded-host": "evil.example" }, `https://lazy.example/api/join?next=https://evil.example`);
      expect(r.headers.get("location")).toMatch(/^\/join(\?error=[a-z]+)?$/);
    }
  });

  it("GET /api/join/link answers only /join for a good token, a bad token, and any added next or callbackUrl", async () => {
    const rid = verifyRequestCookie(cookieOf(await post(form("x@example.com"))), Date.now())!;
    await seedApprovedInvite(db.raw(), { rid, uid: "xxxxxxxxxxxx", invitedAt: Date.now() - 1000 });
    const token = randomBytes(32).toString("base64url");
    await q("UPDATE requests SET join_hash = :h", { h: joinTokenHash(token) });
    const extra = "&next=https%3A%2F%2Fevil.example&callbackUrl=%2F%2Fevil.example";
    for (const query of [`t=${token}${extra}`, `t=${"A".repeat(40)}${extra}`, `t=..%2F..%2Fevil${extra}`, `t=${token}&t=https://evil.example`]) {
      expect((await link(query)).headers.get("location"), query).toMatch(/^\/join(\?error=[a-z]+)?$/);
    }
  });
});
