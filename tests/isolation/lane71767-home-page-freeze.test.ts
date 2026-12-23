// Lane 71767, finding 71738 row 5, Home's half: in freeze a harvest that lands a play only marks
// the payload stale (tests/lane71767-freeze-payload-on-read.test.ts), so /home itself must read
// through getCurrentHomePayload, or Rem's first paint would show the payload from before the
// play. Through the real page over the authz harness, signed in as Rem.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));
vi.mock("next/font/google", () => ({ Figtree: () => ({ variable: "" }), Geist_Mono: () => ({ variable: "" }) }));

import { setBudgetMode } from "@/lib/db";
import { recordRecentPlays } from "@/lib/sync/history";
import { ownerStore } from "../owner-store";
import { become, installSpotify, run, seedRem } from "./authz-harness";

const SLOW = 60_000;
const home = async () => (await import("@/app/(app)/home/page")).default();

beforeAll(() => installSpotify());
afterEach(async () => {
  await setBudgetMode("normal");
}, SLOW);

describe("/home in freeze", () => {
  it("paints a play a harvest landed after the stored payload", async () => {
    await seedRem(); // Rem's plays 60, 50 and 40 minutes ago, and a payload built from them
    await setBudgetMode("freeze");
    const recent = [
      {
        track: {
          id: "rem-t3",
          title: "REM-only-song-3",
          artist: "REM-only-artist",
          uri: "spotify:track:rem-t3",
          album: "REM-only-album",
          albumImage: null,
          durationMs: 200_000,
        },
        playedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
        contextType: null,
        contextUri: null,
      },
    ];
    const sp = { recentlyPlayed: async () => recent, contextName: async () => null } as unknown as Parameters<typeof recordRecentPlays>[0];
    const store = ownerStore();
    expect(await recordRecentPlays(sp, store, recent as unknown as Parameters<typeof recordRecentPlays>[2])).toBe(1);
    // The harvest did not rebuild: the stored payload predates the play.
    expect(JSON.stringify(await store.getHomePayload())).not.toContain("REM-only-song-3");

    await become("rem");
    const o = await run(home);
    expect(o.kind).toBe("value");
    expect(o.kind === "value" ? o.text : "").toContain("REM-only-song-3");
    expect(JSON.stringify(await store.getHomePayload())).toContain("REM-only-song-3");
  }, SLOW);
});
