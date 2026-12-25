// Lane 72736, item 3 (review 72735's nit, actions.ts): saveQueueAction took Save queue's deadline
// after requireActionUser, so a slow gate (a store read, a token refresh) moved the deadline later
// by that long and the action could end past Vercel's 300 s. The deadline is taken at the action's
// entry now.
//
// Real saveQueueAction on the throwaway owner store; requireActionUser takes 30 s here, and
// Service.saveQueue is a spy that records the deadline it is handed (no Spotify call).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetStore } from "./adversarial/helpers";

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/cache", () => ({ revalidatePath: () => {}, revalidateTag: () => {} }));
vi.mock("next/navigation", () => ({
  unstable_rethrow: () => {},
  redirect: () => {
    throw new Error("REDIRECT /login");
  },
}));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return {
    requireActionUser: async () => {
      await new Promise((r) => setTimeout(r, 30_000));
      return { uid: ownerUid(), admin: true };
    },
  };
});
vi.mock("@/lib/auth", async () => {
  const { ownerUid } = await import("./owner-store");
  const t = () => ({ uid: ownerUid(), accessToken: "t" });
  return {
    signIn: async () => {},
    signOut: async () => {},
    spotifyAccessTokenFor: async () => t(),
    readSpotifyAccessToken: async () => t(),
    getValidAccessTokenFor: async () => t(),
  };
});

import { Service, SAVE_QUEUE_DEADLINE_MS, type SaveQueueOpts } from "@/lib/spotify/service";

describe("72736-3: Save queue's deadline starts at the action's entry", () => {
  let clock = Date.now();
  beforeEach(async () => {
    await resetStore();
    vi.useFakeTimers({ now: clock + 3_600_000 });
  });
  afterEach(() => {
    clock = Date.now();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("a 30-s gate does not move the deadline", async () => {
    let handed: number | undefined;
    vi.spyOn(Service.prototype, "saveQueue").mockImplementation(async (_zone, opts?: SaveQueueOpts) => {
      handed = opts?.deadline;
      return { id: "pl1", name: "n", count: 1 };
    });
    const { saveQueueAction } = await import("@/app/(app)/actions");
    const entry = Date.now();
    const run = saveQueueAction(process.env.OWNER_UID as string);
    run.catch(() => {});
    await vi.runAllTimersAsync();
    expect(await run).toMatchObject({ ok: true, count: 1 });
    expect(handed).toBe(entry + SAVE_QUEUE_DEADLINE_MS);
  });
});
