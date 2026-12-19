// Lane 70287, finding 70287-4: syncRecentPlays resolves at most 20 context names per tick
// (src/lib/sync/history.ts, `.slice(0, 20)` over the pending contexts, "cap per sync to be
// gentle"). lane70161-sync-history-pins.test.ts plants 9 contexts, so the cap can rise to 50
// with every test green. Green at main 61d0d71, red on M284a (REPORT.md, Unit 3).
// Scripted Spotify and store, as in that file. No store, no Spotify.
import { describe, expect, it } from "vitest";
import { recordRecentPlays } from "@/lib/sync/history";
// Lane 71710: production split main's syncRecentPlays. The cron's step reads recently-played
// (step.ts, after the bucket's cooldown check) and recordRecentPlays records what it read; this
// stands in for the pair.
const syncRecentPlays = async (
  sp: Parameters<typeof recordRecentPlays>[0],
  store: Parameters<typeof recordRecentPlays>[1],
) => ({ added: await recordRecentPlays(sp, store, await sp.recentlyPlayed(50)) });

type FakeSp = Parameters<typeof syncRecentPlays>[0];
type FakeStore = Parameters<typeof syncRecentPlays>[1];

const item = (i: number) => ({
  track: { id: `t${i}`, title: `Song ${i}`, artist: "Artist", uri: `spotify:track:t${i}`, album: null, albumImage: null, durationMs: 180_000 },
  playedAt: new Date(Date.UTC(2026, 11, 9, 10, i)).toISOString(),
  contextType: "playlist",
  contextUri: `spotify:playlist:p${i}`,
});

function run(n: number) {
  const recent = Array.from({ length: n }, (_, i) => item(i + 1));
  const named: string[] = [];
  const sp = {
    recentlyPlayed: async () => recent,
    contextName: async (uri: string) => {
      named.push(uri);
      return { name: `Name of ${uri}`, type: "playlist" };
    },
  } as unknown as FakeSp;
  const store = {
    recordPlays: async () => 0,
    getContextsFullCheckAt: async () => Date.now() - 60_000,
    unresolvedContextUris: async () => [],
    unseenContexts: async (c: { uri: string; type: string }[]) => c,
    recordContexts: async () => {},
    setContextsFullCheckAt: async () => {},
    homePayloadCurrent: async () => true,
    rebuildHomePayload: async () => {},
  } as unknown as FakeStore;
  return { go: () => syncRecentPlays(sp, store), named };
}

describe("70287-4 history.ts: the per-tick context-name cap", () => {
  it("50 unseen contexts in one tick: 20 names are looked up, the rest wait for the next tick", async () => {
    const h = run(50);
    await h.go();
    expect(h.named).toHaveLength(20);
  });

  it("control: 12 unseen contexts are all looked up", async () => {
    const h = run(12);
    await h.go();
    expect(h.named).toHaveLength(12);
  });
});
