// Lane 71553, finding 70533-2 (decided by lane 71590, DECIDED.md option b: keep the wipe deferred
// and log a failed wipe). logout (src/app/(app)/actions.ts) clears the user's Spotify token row in
// after() "so the background cron can't keep syncing post-logout", but it swallowed a failed
// DELETE with `.catch(() => {})`: the row stayed, the cron kept refreshing and harvesting, and
// nothing said so. Here a failed wipe prints one console.error line naming it, without the
// account's ID or any token (/privacy: "logged by page and message, with no account's ID"), and
// logout still returns before the wipe runs (the wipe stays in after()).
//
// Real db.ts on tests/setup.ts's throwaway SQLite file; the store's clearSpotifyTokens is replaced
// by one that rejects as a dead remote would. after() queues its task until drainAfter().
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  tasks: [] as (() => unknown)[],
  signOuts: 0,
  failClear: false,
  clearCalls: 0,
}));
vi.mock("next/server", () => ({ after: (task: () => unknown) => void h.tasks.push(task) }));
vi.mock("next/navigation", () => ({ unstable_rethrow: () => {} }));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requireActionUser: async () => ({ uid: ownerUid(), admin: true }) };
});
vi.mock("@/lib/auth", () => ({
  signIn: async () => {},
  signOut: async () => {
    h.signOuts++;
  },
  readSpotifyAccessToken: async () => null,
  getValidAccessTokenFor: async () => null,
}));
vi.mock("@/lib/db", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...real,
    forUser: (uid: Parameters<typeof real.forUser>[0]) => {
      const store = real.forUser(uid);
      return {
        ...store,
        clearSpotifyTokens: async (...a: Parameters<typeof store.clearSpotifyTokens>) => {
          h.clearCalls++;
          if (h.failClear) throw new Error("fetch failed");
          return store.clearSpotifyTokens(...a);
        },
      };
    },
  };
});

import { logout } from "@/app/(app)/actions";
import { ownerStore, ownerUid } from "./owner-store";

async function drainAfter(): Promise<PromiseSettledResult<unknown>[]> {
  return Promise.allSettled(h.tasks.splice(0).map(async (t) => t()));
}

let logged: string[];
beforeEach(async () => {
  h.tasks = [];
  h.signOuts = 0;
  h.failClear = false;
  h.clearCalls = 0;
  logged = [];
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    logged.push(a.map(String).join(" "));
  });
  await ownerStore().setSpotifyTokens({ accessToken: "a1", refreshToken: "r1", expiresAt: 4_000_000_000 });
});
afterEach(async () => {
  vi.restoreAllMocks();
  h.failClear = false;
  await ownerStore().clearSpotifyTokens();
});

describe("70533-2: logout logs a failed token wipe", () => {
  it("a failed DELETE prints one console.error line naming the wipe, with no uid and no token", async () => {
    h.failClear = true;
    await logout();

    // Logout returned before the wipe ran: it is still deferred in after().
    expect(h.signOuts).toBe(1);
    expect(h.tasks).toHaveLength(1);
    expect(h.clearCalls, "logout awaited the wipe before returning").toBe(0);

    const settled = await drainAfter();
    expect(h.clearCalls).toBe(1);
    expect(settled.map((s) => s.status), "the after() task rejected").toEqual(["fulfilled"]);

    expect(logged, `console.error lines: ${logged.length}`).toHaveLength(1);
    const line = logged[0];
    expect(line).toMatch(/logout/i);
    expect(line).toMatch(/token/i);
    expect(line).toMatch(/fetch failed/);
    expect(line, "the line names the account").not.toContain(ownerUid());
    expect(line, "the line carries a token").not.toMatch(/\ba1\b|\br1\b/);
    // The row stays: option (b) only makes the failure visible.
    expect(await ownerStore().getSpotifyTokens()).toMatchObject({ refreshToken: "r1" });
  });

  it("control: a wipe that succeeds clears the row and logs nothing", async () => {
    await logout();
    expect(h.signOuts).toBe(1);
    expect(h.clearCalls).toBe(0);
    const settled = await drainAfter();
    expect(settled.map((s) => s.status)).toEqual(["fulfilled"]);
    expect(h.clearCalls).toBe(1);
    expect(logged).toEqual([]);
    expect(await ownerStore().getSpotifyTokens()).toBeNull();
  });
});
