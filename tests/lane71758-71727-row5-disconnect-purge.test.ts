// Lane 71758 (continued by 71830), lane 71727 row 5: /privacy says "Within a day of your account's
// deletion, and every day for five days after it, Lazy Boy tells Vercel to purge every copy labelled
// with your ID." Disconnect ran the deletion job only, so the first purge waited for the daily
// chores (purgeDeparted), up to 26 h later. disconnectAction's after() now expires the user's Data
// Cache entries (expireUserCache) at once; the daily purges stay.
import { beforeEach, describe, expect, it, vi } from "vitest";

const UID = "bbbbbbbbbbbb";
const spy = vi.hoisted(() => ({
  afters: [] as (() => Promise<unknown>)[],
  expired: [] as string[],
  deleted: [] as string[],
  order: [] as string[],
}));
vi.mock("next/server", async (orig) => ({
  ...(await orig<typeof import("next/server")>()),
  after: (task: () => Promise<unknown>) => void spy.afters.push(task),
}));
vi.mock("@/lib/auth", () => ({
  auth: async () => ({ uid: UID }),
  signOut: async () => undefined,
}));
vi.mock("@/lib/session-gate", () => ({
  gateFromSession: () => ({ kind: "allowed", gate: { uid: UID } }),
  logOutGate: async () => null,
}));
vi.mock("@/lib/account", () => ({
  DISCONNECT_WORD: "disconnect",
  disconnect: async () => ({ ok: true, outcome: { kind: "pending", step: "lease" } }),
  disconnectError: () => null,
  logOutFrom: async () => undefined,
}));
vi.mock("@/lib/deletion-runtime", () => ({
  deleteAccount: async (uid: string) => {
    spy.deleted.push(uid);
    spy.order.push("delete");
  },
}));
vi.mock("@/lib/user-cache", async (orig) => ({
  ...(await orig<typeof import("@/lib/user-cache")>()),
  expireUserCache: (uid: string) => {
    spy.expired.push(uid);
    spy.order.push("expire");
  },
}));

const { disconnectAction } = await import("@/app/(app)/actions");

describe("71727 row 5: Disconnect purges the user's Data Cache entries at once", () => {
  beforeEach(() => {
    spy.afters.length = 0;
    spy.expired.length = 0;
    spy.deleted.length = 0;
    spy.order.length = 0;
  });

  it("the action's after() expires the user's entries before the job's lease-window retry", async () => {
    const fd = new FormData();
    fd.set("confirm", "disconnect");
    fd.set("uid", UID);
    await disconnectAction(fd);
    expect(spy.afters).toHaveLength(1);
    vi.useFakeTimers();
    try {
      const work = spy.afters[0]();
      await vi.advanceTimersByTimeAsync(0);
      expect(spy.expired, "the purge runs at once, not after the 52-s wait").toEqual([UID]);
      await vi.advanceTimersByTimeAsync(60_000);
      await work;
    } finally {
      vi.useRealTimers();
    }
    console.log(`71727-5 order=${JSON.stringify(spy.order)}`);
    expect(spy.deleted).toEqual([UID]);
    expect(spy.order).toEqual(["expire", "delete"]);
  });
});
