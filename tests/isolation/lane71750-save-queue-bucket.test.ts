// Lane 71750, 71735 row 4 (finding 7): saveQueueAction had no bucket. Its walk is two player calls
// per queued song, and a long 429 there cools the player bucket for every user's probe. Now it takes
// two per five minutes per user and refuses while `cooldown:player` is live, each without a Spotify
// call. Through the real Auth.js and actions.ts over the authz harness.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));

import { become, installSpotify, seedRem, spotifyCalls } from "./authz-harness";

type Result = { ok: boolean; error?: string };
const actions = async () => (await import("@/app/(app)/actions")) as unknown as Record<string, (...a: unknown[]) => Promise<Result>>;
const spotify = () => spotifyCalls.filter((c) => c.url.startsWith("https://api.spotify.com/"));
// The harness's `next` answers 404, so the walk itself fails; what matters here is whether the
// action reached Spotify at all. True when it did, false when it answered busy with no call.
async function ran(a: Awaited<ReturnType<typeof actions>>): Promise<boolean> {
  const before = spotify().length;
  const r = await a.saveQueueAction(process.env.OWNER_UID as string);
  const called = spotify().length > before;
  if (!called) expect(r).toEqual({ ok: false, error: expect.stringMatching(/Save Queue is busy/) });
  return called;
}

beforeAll(() => installSpotify());
beforeEach(async () => {
  const { clearUserBuckets } = await import("@/lib/user-bucket");
  clearUserBuckets();
  await seedRem();
  await become("rem");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  installSpotify();
});

describe("Save Queue's own window (71735 row 4)", () => {
  it("two saves inside five minutes run; a third returns the busy answer with no Spotify call", async () => {
    const a = await actions();
    expect(await ran(a)).toBe(true);
    expect(await ran(a)).toBe(true);
    spotifyCalls.length = 0;
    const r = await a.saveQueueAction(process.env.OWNER_UID as string);
    expect(r).toEqual({ ok: false, error: expect.stringMatching(/Save Queue is busy/) });
    expect(spotify()).toEqual([]);
  });

  it("five minutes on, a save runs again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.now();
    const a = await actions();
    await a.saveQueueAction(process.env.OWNER_UID as string);
    await a.saveQueueAction(process.env.OWNER_UID as string);
    expect(await ran(a)).toBe(false);
    vi.setSystemTime(t0 + 5 * 60_000);
    expect(await ran(a)).toBe(true);
  });

  it("refuses while cooldown:player is live, with no Spotify call; runs once it has passed", async () => {
    const { extendCooldown } = await import("@/lib/app-db");
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.now();
    await extendCooldown("player", t0 + 30 * 60_000);
    const a = await actions();
    spotifyCalls.length = 0;
    const r = await a.saveQueueAction(process.env.OWNER_UID as string);
    expect(r).toEqual({ ok: false, error: expect.stringMatching(/Save Queue is busy/) });
    expect(spotify()).toEqual([]);
    vi.setSystemTime(t0 + 30 * 60_000 + 1);
    expect(await ran(a)).toBe(true);
  });
});
