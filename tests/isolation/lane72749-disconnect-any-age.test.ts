// Lane 72749 (Rem, Dec 24, 2026: "why do they need to sign in again with spotify to disconnect?"):
// Disconnect takes the typed word from a session of any age. It used to send a sign-in over ten
// minutes old back through Spotify first. The real gate, account.ts, action and page run here over
// the simulated app database; only the deletion job and Auth.js are stand-ins.
import { randomBytes } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const spy = vi.hoisted(() => ({ session: null as unknown, deleted: [] as string[], signOut: [] as unknown[], signIn: 0 }));
vi.mock("next/server", async (orig) => ({ ...(await orig<typeof import("next/server")>()), after: () => {} }));
vi.mock("@/lib/auth", () => ({
  auth: async () => spy.session,
  signOut: async (o: unknown) => void spy.signOut.push(o),
  signIn: async () => void spy.signIn++,
}));
vi.mock("@/lib/deletion-runtime", () => ({
  deleteAccount: async (uid: string) => {
    spy.deleted.push(uid);
    return { kind: "pending", step: "window" };
  },
}));

import { disconnectAction } from "@/app/(app)/actions";
import DisconnectPage from "@/app/(app)/disconnect/page";
import { UserProvider } from "@/components/user-context";
import { readIdentity } from "@/lib/identity-read";
import { sessionFields } from "@/lib/session-gate";
import { appTokenStore } from "@/lib/token-store-app";
import { freshAppDb, seedUser } from "./harness";
import { copy, ESCAPED, html as escaped, unescape } from "../copy-text";

const A = process.env.OWNER_UID as string;
const B = "bbbbbbbbbbbb";
const DAY_S = 86_400;
let db: ReturnType<typeof freshAppDb>;

/** The session auth() serves for a cookie signed in `ageS` seconds ago, by the callback's own two steps. */
async function signedIn(uid: string, ageS: number) {
  const verdict = await readIdentity({ uid, ep: 0, auth_time: Math.floor(Date.now() / 1000) - ageS });
  expect(verdict.kind).toBe("allowed");
  spy.session = { user: {}, ...sessionFields(verdict) };
}
const press = (word: string) => {
  const fd = new FormData();
  fd.set("confirm", word);
  const uid = (spy.session as { uid?: string } | null)?.uid;
  if (uid) fd.set("uid", uid);
  return disconnectAction(fd);
};

beforeEach(async () => {
  Object.assign(spy, { session: null, deleted: [], signOut: [], signIn: 0 });
  db = freshAppDb();
  vi.stubEnv("TOKEN_KEYS", `v1:${randomBytes(32).toString("base64")}`);
  vi.stubEnv("SIGNUPS", "invite");
  await appTokenStore().get(A as never); // opens the app database, which creates its tables
  await seedUser(db.raw(), { uid: A, status: "active", admin: true });
  await seedUser(db.raw(), { uid: B, status: "active" });
});
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
});

describe("Disconnect asks for no fresh sign-in", () => {
  it.each([
    ["a minute", 60],
    ["eleven minutes", 11 * 60],
    ["29 days", 29 * DAY_S],
  ])("a sign-in %s old disconnects with the word typed", async (_age, ageS) => {
    await signedIn(B, ageS);
    expect(await press("disconnect")).toBeUndefined();
    expect(spy.deleted).toEqual([B]);
    expect(spy.signOut).toEqual([{ redirectTo: "/disconnected" }]);
    expect(spy.signIn).toBe(0);
  });

  it("the word, the admin and the signed-out refusals still hold, and delete nothing", async () => {
    await signedIn(B, 29 * DAY_S);
    expect(await press("delete")).toEqual({ ok: false, error: copy("AC23", { word: "disconnect" }) });
    await signedIn(A, 60);
    expect(await press("disconnect")).toEqual({ ok: false, error: copy("AC22") });
    spy.session = null;
    expect(await press("disconnect")).toEqual({ ok: false, error: copy("AC21") });
    expect(spy.deleted).toEqual([]);
    expect(spy.signOut).toEqual([]);
  });

  it("the page shows the export and the word's form at any age, and Rem's line about Spotify", async () => {
    await signedIn(B, 29 * DAY_S);
    const html = renderToStaticMarkup(createElement(UserProvider, { uid: B } as Parameters<typeof UserProvider>[0], await DisconnectPage()));
    expect(html).toContain(escaped(copy("AC13")));
    expect(html).toContain('name="confirm"');
    expect(html).toContain(escaped(copy("AC19")));
    expect(html).not.toContain(escaped(copy("AC9"))); // no fresh sign-in step
    const line = /<p class="text-muted-foreground">(.*?)<\/p>/.exec(html)![1];
    expect(line.replace(/<[^>]+>/g, "").replace(ESCAPED, unescape)).toBe(
      copy("AC20", { link: "spotify.com/account/apps" }),
    );
    expect(/<a [^>]*>/.exec(line)![0]).toMatch(/href="https:\/\/www\.spotify\.com\/account\/apps\/" target="_blank" rel="noreferrer"/);
  });
});
