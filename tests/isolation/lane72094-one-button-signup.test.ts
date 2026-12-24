// Lane 72094 (Rem, Dec 21, 12:32 AM): one Connect Spotify button for everyone. An account Spotify's
// allowlist refuses (/v1/me's 403) lands on "/", which asks once for a name and the account's e-mail
// (screen 3), then shows "Sent!" (screen 4); while the request waits, every app
// page sends that browser back to "/"; once Rem approves, "/" starts the sign-in by itself; a declined
// or expired request says so and offers Connect Spotify again (screen 5). /join is a redirect to "/".
// The strings are the known answers from Rem's message and his review page
// (~/lazyboy-review/2026-12-21_signup-flow/index.html, T5-T14), typed here, not imported.
import { randomBytes } from "node:crypto";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));
vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));
// The waiting screen's poll asks the app router for a refresh; there is none in a static render.
vi.mock("next/navigation", async (orig) => ({ ...(await orig<typeof import("next/navigation")>()), useRouter: () => ({ refresh() {} }) }));

import { ctx, resetContext } from "./authz-context";
import { expectShutJoinReadsNothing, freshAppDb, seedApprovedInvite, seedUser } from "./harness";
import { decoyRequestCookieHeader, REQUEST_COOKIE, signRequestCookie } from "@/lib/request-cookie";
import { SPOTIFY_NOT_REGISTERED } from "@/lib/spotify/userinfo";
import { appTokenStore } from "@/lib/token-store-app";

const PENDING_TITLE = "Sent!";
const PENDING_NOTE = "I have to manually whitelist you, per spotify api rules. Will do at my earliest convenience.";
const CONSENT =
  "By connecting your Spotify account you agree to the Terms and the Privacy Policy. Lazy Boy is responsible for what happens with your Spotify data. Not that it does anything.";

let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number> = {}) => (await db.raw().execute({ sql, args })).rows;

beforeEach(async () => {
  resetContext();
  db = freshAppDb();
  vi.stubEnv("TOKEN_KEYS", `v1:${randomBytes(32).toString("base64")}`);
  vi.stubEnv("SIGNUPS", "invite");
  vi.stubEnv("AUTH_SECRET", "lane72094-auth-secret-0123456789abcdef");
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await appTokenStore().get("aaaaaaaaaaaa" as never);
  await seedUser(db.raw(), { uid: "aaaaaaaaaaaa", status: "active", admin: true });
});
afterEach(() => {
  db.close();
  resetContext();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Out = { kind: "redirect"; to: string } | { kind: "page"; html: string } | { kind: "throw"; message: string };
async function outcome(fn: () => Promise<unknown>): Promise<Out> {
  try {
    const v = await fn();
    return { kind: "page", html: renderToStaticMarkup(v as ReactElement) };
  } catch (e) {
    const digest = (e as { digest?: unknown })?.digest;
    if (typeof digest === "string" && digest.startsWith("NEXT_REDIRECT")) return { kind: "redirect", to: digest.split(";")[2] };
    return { kind: "throw", message: e instanceof Error ? e.message : String(e) };
  }
}
const home = (search: Record<string, string> = {}) =>
  outcome(async () => (await import("@/app/page")).default({ searchParams: Promise.resolve(search) } as never));
const html = (o: Out): string => {
  if (o.kind !== "page") throw new Error(`expected a page, got ${JSON.stringify(o)}`);
  return o.html;
};
// React adds an inline script for a form whose action is a function; it is no text a person reads.
const unscripted = (h: string) => h.replace(/<script[\s\S]*?<\/script>/g, "");
const entities = (s: string) => s.replace(/&#x27;|&apos;/g, "'").replace(/&amp;/g, "&");
/** What a person reads, one space between elements. */
const text = (h: string) =>
  entities(unscripted(h).replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
/** The same with inline tags dropped in place, for a sentence that carries links. */
const prose = (h: string) => entities(unscripted(h).replace(/<[^>]+>/g, "")).replace(/\s+/g, " ");

/** The form's own POST, with the fields "/"'s form sends; the cookie it sets goes into the jar. */
async function sendRequest(email = "jo@example.com", name = "Jo"): Promise<{ id: string; location: string | null }> {
  const { POST } = await import("@/app/api/join/route");
  const r = await POST(
    new Request("https://lazy.example/api/join", {
      method: "POST",
      body: new URLSearchParams({ agree: "on", name, email }).toString(),
      headers: { "content-type": "application/x-www-form-urlencoded" },
    }),
  );
  const header = r.headers.get("set-cookie");
  if (header) ctx.cookies.set(REQUEST_COOKIE, header.split(";")[0].slice(REQUEST_COOKIE.length + 1));
  const rows = await q("SELECT id FROM requests WHERE email = :e", { e: email });
  return { id: String(rows[0]?.id ?? ""), location: r.headers.get("location") };
}

describe("1. /login: one button", () => {
  const login = async () => prose(html(await outcome(async () => (await import("@/app/(auth)/login/page")).default({ searchParams: Promise.resolve({}) }))));

  it("Connect Spotify and the consent line as Rem set it, and no 'Ask to join' link, under either SIGNUPS", async () => {
    for (const mode of ["invite", "owner"]) {
      vi.stubEnv("SIGNUPS", mode);
      const t = await login();
      expect(t.match(/Connect Spotify/g), mode).toHaveLength(1);
      expect(t, mode).toContain(CONSENT);
      expect(t, mode).not.toContain("Ask to join");
      expect(t, mode).not.toContain("New here?");
    }
    const h = html(await outcome(async () => (await import("@/app/(auth)/login/page")).default({ searchParams: Promise.resolve({}) })));
    expect(h).not.toContain('href="/join"');
    expect(h.match(/<button/g)).toHaveLength(1);
    expect(h).toContain("bg-[#fafafa]");
  });
});

describe("2. Spotify's 403 at sign-in lands on /", () => {
  const decide = async (profile: Record<string, unknown>) => (await import("@/lib/auth")).signInDecision(profile);

  it("with no request cookie, with one, and with one that is altered: /?from=spotify; under SIGNUPS=owner /login as before", async () => {
    expect(await decide({ id: SPOTIFY_NOT_REGISTERED })).toBe("/?from=spotify");
    await sendRequest();
    expect(await decide({ id: SPOTIFY_NOT_REGISTERED })).toBe("/?from=spotify");
    ctx.cookies.set(REQUEST_COOKIE, `${ctx.cookies.get(REQUEST_COOKIE)!.slice(0, -2)}xx`);
    expect(await decide({ id: SPOTIFY_NOT_REGISTERED })).toBe("/?from=spotify");
    vi.stubEnv("SIGNUPS", "owner");
    expect(await decide({ id: SPOTIFY_NOT_REGISTERED })).toBe("/login?error=SpotifyNotRegistered");
  });

  it("/ keeps today's redirect to /home for a browser with no request that did not just come back from Spotify", async () => {
    expect(await home()).toEqual({ kind: "redirect", to: "/home" });
    expect(await home({ from: "elsewhere" })).toEqual({ kind: "redirect", to: "/home" });
    expect(await home({ error: "not-a-code" })).toEqual({ kind: "redirect", to: "/home" });
  });

  it("/?from=spotify with no request: the form; under SIGNUPS=owner, on to /home as before", async () => {
    expect(text(html(await home({ from: "spotify" })))).toContain("Almost there");
    vi.stubEnv("SIGNUPS", "owner");
    expect(await home({ from: "spotify" })).toEqual({ kind: "redirect", to: "/home" });
  });
});

describe("3. the pending view on /", () => {
  it("no request yet: two fields, Name and Spotify account e-mail, and one button, Send request, posting to /api/join", async () => {
    const h = html(await home({ from: "spotify" }));
    const t = text(h);
    // The consent line above Send request (lane 72732); text() leaves a space before the period after its link.
    expect(t.replace("Policy .", "Policy.")).toBe(`Almost there Tell Rem who you are so he can let you in. Name Spotify account e-mail ${CONSENT} Send request`);
    const form = h.match(/<form[^>]*>/g) ?? [];
    expect(form).toHaveLength(1);
    expect(form[0]).toContain('action="/api/join"');
    expect(form[0]).toContain('method="post"');
    expect(h).toContain('<input type="hidden" name="agree" value="on"/>');
    const inputs = [...h.matchAll(/<input[^>]*>/g)].map((m) => m[0]);
    const visible = inputs.filter((i) => !i.includes('type="hidden"'));
    expect(visible).toHaveLength(2);
    expect(visible[0]).toContain('name="name"');
    expect(visible[1]).toContain('name="email"');
    expect(visible[1]).toContain('type="email"');
    expect(h).not.toContain('type="checkbox"');
    expect(h.match(/<button/g)).toHaveLength(1);
    expect(h).toContain('src="/lazyboy-recliner.svg"');
  });

  it("the form's own fields file a request through POST /api/join, and / then shows Rem's two lines, the heading above the smaller note", async () => {
    const { id, location } = await sendRequest("jo@example.com", "Jo");
    expect(location).toBe("/join");
    expect(await q("SELECT name, email, status FROM requests WHERE id = :id", { id })).toEqual([
      { name: "Jo", email: "jo@example.com", status: "pending" },
    ]);
    const h = html(await home());
    expect(text(h)).toBe(`${PENDING_TITLE} ${PENDING_NOTE}`);
    expect(h).toMatch(new RegExp(`<h1[^>]*>${PENDING_TITLE}</h1>`));
    expect(h).toMatch(/<p class="[^"]*text-\[0\.78125rem\][^"]*">I have to manually whitelist you/);
    expect(h).not.toContain("jo@example.com");
    expect(h).not.toContain("<form");
  });

  it("a form refusal comes back to / with its line above the form", async () => {
    const { location } = await sendRequest("not-an-address");
    expect(location).toBe("/join?error=email");
    expect(await outcome(async () => (await import("@/app/(auth)/join/page")).default({ searchParams: Promise.resolve({ error: "email" }) }))).toEqual({
      kind: "redirect",
      to: "/?error=email",
    });
    const t = text(html(await home({ error: "email" })));
    expect(t).toContain("That doesn't look like an e-mail address.");
    expect(t.indexOf("That doesn't look")).toBeLessThan(t.indexOf("Send request"));
  });

  it("a waiting request back from Spotify is shown on plain /, the URL the poll refreshes", async () => {
    await sendRequest();
    expect(await home({ from: "spotify" })).toEqual({ kind: "redirect", to: "/" });
    expect(text(html(await home()))).toContain(PENDING_TITLE);
  });

  it("a decoy cookie (an address that already asked) renders exactly as a real waiting request", async () => {
    await sendRequest();
    const real = html(await home());
    ctx.cookies.set(REQUEST_COOKIE, decoyRequestCookieHeader(Date.now(), false).split(";")[0].slice(REQUEST_COOKIE.length + 1));
    expect(html(await home())).toBe(real);
  });

  it("reads only the request its own cookie names: B approved does not change A's waiting screen", async () => {
    const a = await sendRequest("a@example.com");
    resetContext();
    const b = await sendRequest("b@example.com");
    await seedApprovedInvite(db.raw(), { rid: b.id, uid: "bbbbbbbbbbbb", invitedAt: Date.now() - 1000 });
    ctx.cookies.set(REQUEST_COOKIE, signRequestCookie(a.id, Date.now()));
    expect(text(html(await home()))).toBe(`${PENDING_TITLE} ${PENDING_NOTE}`);
  });

  it("a failed read shows the waiting screen, never the declined one", async () => {
    await sendRequest();
    const appDb = await import("@/lib/app-db");
    vi.spyOn(appDb, "requestState").mockRejectedValue(new Error("store down"));
    const t = text(html(await home()));
    expect(t).toContain(PENDING_TITLE);
    expect(t).not.toContain("couldn't add you");
  });

  it("under SIGNUPS=owner the cookie counts for nothing and the app database is sent nothing for it", async () => {
    ctx.cookies.set(REQUEST_COOKIE, signRequestCookie("abcdefghijkl", Date.now()));
    vi.stubEnv("SIGNUPS", "owner");
    expect(await home()).toEqual({ kind: "redirect", to: "/home" });
    await expectShutJoinReadsNothing(() => home());
  });

  it("a live session goes on to /home whatever the cookie says", async () => {
    await sendRequest();
    const gate = await import("@/lib/require-user");
    vi.spyOn(gate, "requireUser").mockResolvedValue({ kind: "allowed", gate: { uid: "aaaaaaaaaaaa" as never, admin: true } });
    expect(await home()).toEqual({ kind: "redirect", to: "/home" });
    expect(await home({ from: "spotify" })).toEqual({ kind: "redirect", to: "/home" });
  });
});

describe("4. while pending, the app pages send the browser back to /", () => {
  const pages: [string, () => Promise<unknown>][] = [
    ["/home", async () => (await import("@/app/(app)/home/page")).default()],
    ["/playlists", async () => (await import("@/app/(app)/playlists/page")).default()],
    ["/usage", async () => (await import("@/app/(app)/usage/page")).default()],
    ["/admin/requests", async () => (await import("@/app/(app)/admin/requests/page")).default()],
    ["/disconnect", async () => (await import("@/app/(app)/disconnect/page")).default()],
    ["(app) layout, which holds /friends", async () => (await import("@/app/(app)/layout")).default({ children: null })],
    ["/join", async () => (await import("@/app/(auth)/join/page")).default({ searchParams: Promise.resolve({}) })],
  ];

  it("with a request cookie: every page redirects to /", async () => {
    await sendRequest();
    for (const [name, page] of pages) expect(await outcome(page), name).toEqual({ kind: "redirect", to: "/" });
  });

  it("with none, or with one that is altered, or under SIGNUPS=owner: /login as now (and /join to /)", async () => {
    const check = async (why: string) => {
      for (const [name, page] of pages) {
        expect(await outcome(page), `${why}: ${name}`).toEqual({ kind: "redirect", to: name === "/join" ? "/" : "/login" });
      }
    };
    await check("no cookie");
    await sendRequest();
    const good = ctx.cookies.get(REQUEST_COOKIE)!;
    ctx.cookies.set(REQUEST_COOKIE, `${good.slice(0, -2)}xx`);
    await check("altered");
    ctx.cookies.set(REQUEST_COOKIE, good);
    vi.stubEnv("SIGNUPS", "owner");
    await check("owner");
  });

  it("requirePageUser itself: / for the cookie's holder, /login for anyone else", async () => {
    const { requirePageUser } = await import("@/lib/require-user");
    expect(await outcome(() => requirePageUser())).toEqual({ kind: "redirect", to: "/login" });
    await sendRequest();
    expect(await outcome(() => requirePageUser())).toEqual({ kind: "redirect", to: "/" });
  });
});

describe("5. once Rem approves, / starts the sign-in; declined or expired says so", () => {
  it("approved: the waiting lines go and the Connect Spotify form is there to submit itself", async () => {
    const { id } = await sendRequest();
    expect(text(html(await home()))).toContain(PENDING_TITLE);
    await seedApprovedInvite(db.raw(), { rid: id, uid: "xxxxxxxxxxxx", invitedAt: Date.now() - 1000 });
    const h = html(await home());
    expect(h).not.toContain(PENDING_TITLE);
    expect(text(h)).toContain("Connect Spotify");
    expect(h).toMatch(/<form[^>]*>[\s\S]*<button[^>]*type="submit"[^>]*>Connect Spotify<\/button>/);
    // No consent line after /login's (Rem, Dec 23).
    expect(prose(h)).not.toContain(CONSENT);
  });

  it("the friend's sign-in then claims the invite, and / sends the connected browser to /login, which sends a live session to /home", async () => {
    const { id } = await sendRequest();
    await seedApprovedInvite(db.raw(), { rid: id, uid: "xxxxxxxxxxxx", invitedAt: Date.now() - 1000 });
    expect(await (await import("@/lib/auth")).signInDecision({ id: "sp-jo", account_id: "acct-jo" })).toBe(true);
    expect(await q("SELECT status FROM requests WHERE id = :id", { id })).toEqual([{ status: "claimed" }]);
    expect(await home()).toEqual({ kind: "redirect", to: "/login" });
  });

  // Review of 4937c2da: an approval can reach the database before Spotify's allowlist has the account,
  // so this refusal must not claim the e-mail is wrong.
  it("approved but Spotify refused the sign-in: one short line, Connect Spotify, the form, and no second automatic sign-in", async () => {
    const { id } = await sendRequest();
    await seedApprovedInvite(db.raw(), { rid: id, uid: "xxxxxxxxxxxx", invitedAt: Date.now() - 1000 });
    expect(await (await import("@/lib/auth")).signInDecision({ id: SPOTIFY_NOT_REGISTERED })).toBe("/?from=spotify");
    const t = text(html(await home({ from: "spotify" })));
    expect(t).not.toContain("doesn't match");
    expect(t).toContain("Sorry, we ran into an issue.");
    expect(t).not.toContain("Spotify hasn't let this account in yet.");
    expect(t).toContain("Connect Spotify");
    expect(t).toContain("Send request");
    expect(t).not.toContain("Taking you to Spotify");
    expect(prose(html(await home({ from: "spotify" })))).not.toContain(CONSENT);
  });

  for (const [why, end] of [
    ["declined", "UPDATE requests SET status = 'rejected'"],
    ["expired (swept)", "DELETE FROM requests"],
  ] as const) {
    it(`${why}: says so plainly with Connect Spotify; the refusal Connect brings back asks for a new request`, async () => {
      await sendRequest();
      await q(end);
      const h = html(await home());
      expect(text(h)).toMatch(/^Rem couldn't add you\. Your request was declined or ran out\. You can send a new one\. Connect Spotify$/);
      // No consent line under it: /login's was seen first (Rem, Dec 23).
      const form = h.slice(h.indexOf("<form"), h.indexOf("</form>"));
      expect(form).toContain(">Connect Spotify</button>");
      expect(prose(h)).not.toContain(CONSENT);
      expect(text(html(await home({ from: "spotify" })))).toContain("Almost there");
    });
  }
});

describe("6. /join is a redirect to /", () => {
  it("with no cookie, with one, and with an error code / has no line for", async () => {
    const join = (search: Record<string, string>) =>
      outcome(async () => (await import("@/app/(auth)/join/page")).default({ searchParams: Promise.resolve(search) }));
    expect(await join({})).toEqual({ kind: "redirect", to: "/" });
    expect(await join({ error: "spotify" })).toEqual({ kind: "redirect", to: "/" });
    await sendRequest();
    expect(await join({})).toEqual({ kind: "redirect", to: "/" });
    expect(await join({ error: "busy" })).toEqual({ kind: "redirect", to: "/?error=busy" });
  });
});
