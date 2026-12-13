// syncRecentPlays end-to-end: a fake Spotify service feeding the REAL store — cooldown
// gating, context resolution + negative caching, the home-payload rebuild trigger.
import { describe, expect, it, vi } from "vitest";
import { syncRecentPlays } from "@/lib/sync/history";
import { getSpotifyCooldownUntil, setSpotifyCooldownUntil } from "@/lib/db";
import { ownerStore } from "./owner-store";

const store = ownerStore();

type FakeSp = Parameters<typeof syncRecentPlays>[0];

// The wire shape sp.recentlyPlayed hands back: {track, playedAt, contextType, contextUri}.
type RecentItem = {
  track: {
    id: string;
    title: string;
    artist: string;
    uri: string;
    album: string | null;
    albumImage: string | null;
    durationMs: number | null;
  };
  playedAt: string;
  contextType: string | null;
  contextUri: string | null;
};

function fakeSp(opts: {
  recent: RecentItem[];
  contexts?: Record<string, { name: string; type: string } | null>;
}): FakeSp {
  return {
    recentlyPlayed: async () => opts.recent,
    contextName: async (uri: string) => {
      const hit = opts.contexts?.[uri];
      if (hit === undefined) throw new Error("transient");
      return hit;
    },
  } as unknown as FakeSp;
}

const DAY = "2026-08-11";
const rec = (id: string, hhmm: string, ctx?: string): RecentItem => ({
  track: {
    id,
    title: `Song ${id}`,
    artist: "Artist",
    uri: `spotify:track:${id}`,
    album: null,
    albumImage: null,
    durationMs: 180000,
  },
  playedAt: `${DAY}T${hhmm}:00.000Z`,
  contextType: ctx ? "playlist" : null,
  contextUri: ctx ?? null,
});

// The rerun case reads the first case's Home payload, and the cooldown case would starve the first case's harvest, so the cases keep file order (70793-2).
describe("syncRecentPlays (fake Spotify, real store)", { shuffle: false }, () => {
  it("harvests, resolves context names, negative-caches dead ones, rebuilds the payload", async () => {
    const sp = fakeSp({
      recent: [rec("s2", "10:10", "spotify:playlist:good"), rec("s1", "10:00", "spotify:playlist:dead")],
      contexts: {
        "spotify:playlist:good": { name: "Good List", type: "playlist" },
        "spotify:playlist:dead": null, // 403/404 → negative cache
      },
    });
    // The payload's day strip is a now-relative window; pin only Date near DAY for the
    // harvest + rebuild, so the test does not age out of it.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-08-13T12:00:00Z"));
    let added: number;
    let payload: Awaited<ReturnType<typeof store.getHomePayload>>;
    try {
      ({ added } = await syncRecentPlays(sp, store));
      payload = await store.getHomePayload();
    } finally {
      vi.useRealTimers();
    }
    expect(added).toBe(2);
    expect(await store.getContextName("spotify:playlist:good")).toBe("Good List");
    expect(await store.getContextName("spotify:playlist:dead")).toBeNull(); // negative, not undefined
    expect(payload).not.toBeNull(); // rebuild ran because plays landed
    expect(payload!.daily.some((d) => d.day === DAY)).toBe(true);
    const rows = await store.getPlaysByDay(DAY, 0);
    expect(rows.find((r) => r.id === "s2")?.source).toBe("Good List");
  });

  it("a second run with the same window adds nothing and skips the rebuild", async () => {
    const sp = fakeSp({ recent: [rec("s2", "10:10", "spotify:playlist:good")], contexts: {} });
    const before = (await store.getHomePayload())!.builtAt;
    // Pinned to the first test's season: on the real clock New York's offset can differ from the
    // one the payload was built with, and homePayloadCurrent rebuilds on that (finding 70115-3).
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-08-13T12:02:00Z"));
    let added: number;
    try {
      ({ added } = await syncRecentPlays(sp, store));
    } finally {
      vi.useRealTimers();
    }
    expect(added).toBe(0);
    expect((await store.getHomePayload())!.builtAt).toBe(before); // unchanged
  });

  it("a persisted cooldown suppresses the harvest entirely", async () => {
    await setSpotifyCooldownUntil(Date.now() + 60_000);
    expect(await getSpotifyCooldownUntil()).toBeGreaterThan(Date.now());
    let called = 0;
    const sp = {
      recentlyPlayed: async () => {
        called += 1;
        return [];
      },
    } as unknown as FakeSp;
    const r = await syncRecentPlays(sp, store);
    expect(r.skipped).toBe("cooldown");
    expect(called).toBe(0); // zero Spotify calls
  });
});
