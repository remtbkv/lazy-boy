// Lane 8573, finding 7994-2 (ported from lane 7994's red test). syncRecentPlays used to rebuild the
// Home payload only when THIS call inserted plays (or the row was absent). A call cut off after
// recordPlays committed — a store error in the context steps, or the rebuild itself failing —
// left the plays stored and the old payload in place, and the rerun, which inserts nothing, never
// rebuilt it. The rebuild now also runs when the payload is older than the newest stored play; a
// steady tick with a current payload still rebuilds nothing.
//
// Fake Spotify, real store; the store copies wrap one method each and count the rebuilds.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordRecentPlays } from "@/lib/sync/history";
// Lane 71710: production split main's syncRecentPlays. The cron's step reads recently-played
// (step.ts, after the bucket's cooldown check) and recordRecentPlays records what it read; this
// stands in for the pair.
const syncRecentPlays = async (
  sp: Parameters<typeof recordRecentPlays>[0],
  store: Parameters<typeof recordRecentPlays>[1],
) => ({ added: await recordRecentPlays(sp, store, await sp.recentlyPlayed(50)) });
import { ownerStore } from "./owner-store";

const owner = ownerStore();
type FakeSp = Parameters<typeof syncRecentPlays>[0];

const NOW = new Date("2026-12-09T15:00:00Z");
const DAY = "2026-12-09";
const rec = (id: string, at: string, ctx: string | null) => ({
  track: { id, title: `Song ${id}`, artist: "Artist", uri: `spotify:track:${id}`, album: null, albumImage: null, durationMs: 180_000 },
  playedAt: at,
  contextType: ctx ? "playlist" : null,
  contextUri: ctx,
});
const sp = (recent: ReturnType<typeof rec>[]): FakeSp =>
  ({ recentlyPlayed: async () => recent, contextName: async () => ({ name: "List", type: "playlist" }) }) as unknown as FakeSp;

/** The owner's store, counting rebuilds; `blip` names one method that throws on its first call. */
function counted(blip?: "recordContexts" | "rebuildHomePayload") {
  const s = { rebuilds: 0, thrown: false };
  const store = {
    ...owner,
    recordContexts: async (c: Parameters<typeof owner.recordContexts>[0]) => {
      if (blip === "recordContexts" && !s.thrown) {
        s.thrown = true;
        throw new Error("store blip in recordContexts");
      }
      return owner.recordContexts(c);
    },
    rebuildHomePayload: async () => {
      s.rebuilds += 1;
      if (blip === "rebuildHomePayload" && !s.thrown) {
        s.thrown = true;
        throw new Error("store blip in rebuildHomePayload");
      }
      return owner.rebuildHomePayload();
    },
  };
  return { s, store };
}

const payloadIds = async () => (await owner.getHomePayload())!.initialTracks.map((r) => r.id).sort();
const storeIds = async () => (await owner.getPlaysByDay(DAY, 0)).map((r) => r.id).sort();

// The rerun cases expect p1 and p2 already stored by the first case, so the cases keep file order (70793-2).
describe("7994-2: a rerun after a cut-off history sync rebuilds the stale Home payload", { shuffle: false }, () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => vi.useRealTimers());

  it("a context-write blip after the plays landed: the rerun adds 0 and still rebuilds", async () => {
    // A steady store: one play, payload built.
    await syncRecentPlays(sp([rec("p1", `${DAY}T12:00:00.000Z`, null)]), owner);
    expect(await payloadIds()).toEqual(["p1"]);

    const recent = [rec("p2", `${DAY}T14:00:00.000Z`, "spotify:playlist:new"), rec("p1", `${DAY}T12:00:00.000Z`, null)];
    const { s, store } = counted("recordContexts");
    await expect(syncRecentPlays(sp(recent), store)).rejects.toThrow("store blip in recordContexts");
    expect(await storeIds()).toEqual(["p1", "p2"]);
    expect(await payloadIds()).toEqual(["p1"]); // the cut-off call left the old payload

    const retry = await syncRecentPlays(sp(recent), store);
    expect(retry.added).toBe(0);
    expect(s.rebuilds).toBe(1);
    expect(await payloadIds()).toEqual(["p1", "p2"]);
  });

  it("a failed rebuild after the plays landed: the rerun adds 0 and still rebuilds", async () => {
    const recent = [
      rec("p3", `${DAY}T14:30:00.000Z`, null),
      rec("p2", `${DAY}T14:00:00.000Z`, "spotify:playlist:new"),
      rec("p1", `${DAY}T12:00:00.000Z`, null),
    ];
    const { s, store } = counted("rebuildHomePayload");
    const first = await syncRecentPlays(sp(recent), store); // the rebuild's failure is swallowed
    expect(first.added).toBe(1);
    expect(await payloadIds()).not.toContain("p3");

    const retry = await syncRecentPlays(sp(recent), store);
    expect(retry.added).toBe(0);
    expect(s.rebuilds).toBe(2);
    expect(await payloadIds()).toEqual(["p1", "p2", "p3"]);
  });

  it("control: a rerun over a current payload rebuilds nothing", async () => {
    const recent = [rec("p3", `${DAY}T14:30:00.000Z`, null), rec("p1", `${DAY}T12:00:00.000Z`, null)];
    await syncRecentPlays(sp(recent), owner);
    await owner.rebuildHomePayload(); // current over every stored play, whatever the tests above left
    const { s, store } = counted();
    const again = await syncRecentPlays(sp(recent), store);
    expect(again.added).toBe(0);
    expect(s.rebuilds).toBe(0);
    expect(await payloadIds()).toEqual(["p1", "p2", "p3"]);
  });
});
