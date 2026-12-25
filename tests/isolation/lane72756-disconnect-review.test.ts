// Lane 72756: adversarial review of fix/72749-disconnect. The real Auth.js, gate, account.ts, action
// and page; only the deletion job is a recorder, so a test reads which uid it was handed.
import { createClient } from "@libsql/client";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const spy = vi.hoisted(() => ({ deleted: [] as string[] }));
vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));
vi.mock("@/lib/deletion-runtime", () => ({
  deleteAccount: async (uid: string) => {
    spy.deleted.push(uid);
    return { kind: "pending", step: "window" };
  },
}));

import { ctx, resetContext } from "./authz-context";
import { installSpotify, SECRETS, seedRem, sessionCookie } from "./authz-harness";

const { auth } = await import("@/lib/auth");
const { disconnectAction } = await import("@/app/(app)/actions");
const { default: DisconnectPage } = await import("@/app/(app)/disconnect/page");
const { UserProvider } = await import("@/components/user-context");
const { appDatabaseUrl } = await import("@/lib/app-db");

const COOKIE = "authjs.session-token";
const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const ago = (s: number) => ({ auth_time: Math.floor(Date.now() / 1000) - s });

async function app(sql: string, args: string[] = []) {
  const c = createClient({ url: appDatabaseUrl(), intMode: "number" });
  try {
    return (await c.execute({ sql, args })).rows.map((r) => ({ ...r }));
  } finally {
    c.close();
  }
}
async function cookieOf(who: "rem" | "friendA" | "friendB", extra: Record<string, unknown> = {}, secret: string = SECRETS.auth) {
  resetContext();
  ctx.cookies.set(COOKIE, await sessionCookie(who, secret, extra));
}
// The form posts the uid its page was rendered for; unless a case names one, the session's own.
async function press(fields: Record<string, string>) {
  const fd = new FormData();
  const own = (await auth().catch(() => null))?.uid;
  if (own) fd.set("uid", own);
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return disconnectAction(fd).catch((e: unknown) => String((e as { digest?: unknown }).digest ?? e));
}

beforeAll(() => installSpotify());
beforeEach(async () => {
  spy.deleted.length = 0;
  vi.stubEnv("SIGNUPS", "invite");
  await seedRem();
});
afterEach(() => {
  vi.unstubAllEnvs();
  installSpotify();
});

describe("which uid the job is handed", () => {
  it("control: a 29-day-old session deletes its own uid, whatever other fields name", async () => {
    await cookieOf("friendB", ago(29 * 86_400));
    expect((await auth())?.uid).toBe(B);
    await press({ confirm: "disconnect", u: A, user: A });
    expect(spy.deleted).toEqual([B]);
  });

  it.each([["another uid", A], ["no uid", ""]])("a form naming %s deletes nothing and reloads the tab", async (_n, uid) => {
    await cookieOf("friendB", ago(60));
    expect(await press({ confirm: "disconnect", uid })).toMatchObject({ ok: false, stale: true }); // lane 0780: a redirect kept the tab A's
    expect(spy.deleted).toEqual([]);
  });

  it.each<[string, () => Promise<void>]>([
    ["a cookie forged without AUTH_SECRET", () => cookieOf("friendB", {}, SECRETS.authForged)],
    ["a cookie from before the AUTH_SECRET rotation", () => cookieOf("friendB", {}, SECRETS.authOld)],
    ["a cookie whose epoch moved (Log out elsewhere)", async () => {
      await cookieOf("friendB");
      await app("UPDATE users SET session_epoch = session_epoch + 1 WHERE uid = ?", [B]);
    }],
    ["a sign-in 31 days old", () => cookieOf("friendB", ago(31 * 86_400))],
    ["a cookie with no auth_time", () => cookieOf("friendB", { auth_time: undefined })],
    ["an account already being deleted", async () => {
      await cookieOf("friendB");
      await app("UPDATE users SET status = 'deleting' WHERE uid = ?", [B]);
    }],
    ["a dead Spotify grant (no token row)", async () => {
      await cookieOf("friendB");
      await app("DELETE FROM user_tokens WHERE uid = ?", [B]);
    }],
    ["sign-ups frozen (SIGNUPS=owner)", async () => {
      await cookieOf("friendB");
      vi.stubEnv("SIGNUPS", "owner");
    }],
    ["an identity check that could not run", async () => {
      await cookieOf("friendB");
      await app("ALTER TABLE users RENAME TO users_gone");
    }],
    ["the admin", () => cookieOf("rem")],
    ["no session", async () => resetContext()],
  ])("%s deletes nothing", async (name, arrange) => {
    await arrange();
    try {
      expect(await press({ confirm: "disconnect" })).toMatchObject({ ok: false });
      expect(spy.deleted).toEqual([]);
      if (name.startsWith("an identity check")) expect((await auth())?.idUnavailable).toBe(true);
    } finally {
      if (name.startsWith("an identity check")) await app("ALTER TABLE users_gone RENAME TO users");
    }
  });

  it("no word, no deletion", async () => {
    await cookieOf("friendB");
    for (const f of [{} as Record<string, string>, { confirm: "" }, { confirm: "delete" }, { confirm: "disconnect me" }]) expect(await press(f)).toMatchObject({ ok: false });
    expect(spy.deleted).toEqual([]);
  });
});

describe("the session's payload", () => {
  it("names who the request runs as and no sign-in time or claim", async () => {
    await cookieOf("friendB", ago(3600));
    const s = (await auth()) as unknown as Record<string, unknown>;
    expect(Object.keys(s).filter((k) => s[k] !== undefined).sort()).toEqual(["admin", "expires", "uid", "user"]);
  });
});

describe("F1: a tab rendered for A, in a browser now signed in as B", () => {
  it("A's form, submitted after B signed in an hour ago in another tab, does not delete B", async () => {
    await cookieOf("friendA", ago(60));
    const html = renderToStaticMarkup(createElement(UserProvider, { uid: A } as Parameters<typeof UserProvider>[0], await DisconnectPage()));
    // Every field A's page itself would post, so a fix that carries the page's uid passes here.
    const fields: Record<string, string> = {};
    for (const [tag] of html.matchAll(/<input [^>]*>/g)) {
      const n = /name="([^"]*)"/.exec(tag)?.[1];
      if (n) fields[n] = /value="([^"]*)"/.exec(tag)?.[1] ?? "";
    }
    expect(Object.keys(fields)).toContain("confirm");
    await cookieOf("friendB", ago(3600)); // the other tab's sign-in replaced the cookie
    await press({ ...fields, confirm: "disconnect" });
    expect(spy.deleted).toEqual([]);
  });
});
