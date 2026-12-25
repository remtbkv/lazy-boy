// Lane 72734, item 4 (final review of lanes 72721/72728): /reconnect rendered ClearUserStorage for
// every session it did not send to /home, so when the gate could not be read (auth() threw, or the
// identity read was unavailable) a possibly healthy session's browser stores were wiped. It clears
// only on a confirmed dead grant now.
//
// The page rendered to markup with the session, the reads and ClearUserStorage mocked (the lane
// 72732 harness); ClearUserStorage renders a marker so the markup shows whether it is there.
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { copy, html as escaped } from "./copy-text";

const s = vi.hoisted(() => ({ session: null as null | Record<string, unknown>, authThrows: false }));
vi.mock("@/lib/auth", () => ({
  auth: async () => {
    if (s.authThrows) throw new Error("identity read failed");
    return s.session;
  },
}));
vi.mock("@/app/(app)/actions", () => ({ login: async () => {} }));
vi.mock("@/components/clear-user-storage", () => ({ ClearUserStorage: () => "CLEARS-STORES" }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect ${to}`);
  },
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/app-db", () => ({ readIdentityRow: async () => null }));
vi.mock("@/lib/db", () => ({ forUser: () => ({ getUserTz: async () => null, getUserTzOffset: async () => null }) }));

const UID = "aaaaaaaaaaaa";
const render = async () => {
  const { default: Reconnect } = await import("@/app/(auth)/reconnect/page");
  return renderToStaticMarkup(await Reconnect());
};

beforeEach(() => {
  Object.assign(s, { session: null, authThrows: false });
});

describe("72734-4: /reconnect clears the browser's stores only on a confirmed dead grant", () => {
  it("a session that cannot be read: the page renders and clears nothing", async () => {
    s.authThrows = true;
    const html = await render();
    expect(html).toContain(escaped(copy("AC6")));
    expect(html).not.toContain("CLEARS-STORES");
  });

  it("an identity read that is unavailable: the page renders and clears nothing", async () => {
    s.session = { user: {}, expires: "", uid: UID, idUnavailable: true };
    const html = await render();
    expect(html).toContain(escaped(copy("AC6")));
    expect(html).not.toContain("CLEARS-STORES");
  });

  it("no session: nothing to clear for (a sign-out cleared it, /login clears too)", async () => {
    expect(await render()).not.toContain("CLEARS-STORES");
  });

  it("(control) a dead grant clears the stores", async () => {
    s.session = { user: {}, expires: "", uid: UID, admin: false, error: "RefreshAccessTokenError" };
    expect(await render()).toContain("CLEARS-STORES");
  });
});
