// Lane 70178 (hand mutants over history-actions.ts): the delta read's two boundaries, at the
// play counts where they decide the answer. Lane 8057's tests hold the far side of each (60 plays,
// 1,001 plays a minute apart); these hold the edge itself:
//  - the read-on test `minuteOf(rows[49]) >= sinceMinute`: when the 50th newest play sits IN the
//    held minute and a 51st play shares that minute, the refresh must read on and return both
//    (the same-minute replay T2.5 re-delivers), not stop at 50;
//  - HISTORY_DELTA_MAX = 1000: 999 plays newer than the held minute fit in one delta;
//  - the ceiling test `minuteOf(rows[last]) >= sinceMinute`: 1,001 plays at or after the held
//    minute (two of them in it) are more than one delta carries, so the answer is historyBehind,
//    never a 1,000-row delta that leaves one play out of search.
// Real lib code over the throwaway local store (tests/setup.ts); the gate and the Spotify client
// are stand-ins, freeze mode keeps the harvest off. Each test's plays are newer than the last's.
import { describe, expect, it, vi } from "vitest";

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({ unstable_rethrow: () => {} }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/auth", () => ({}));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requireActionUser: async () => ({ uid: ownerUid(), admin: true }) };
});
vi.mock("@/lib/session", () => ({
  getSpotify: async () => ({ recentlyPlayed: async () => [], contextName: async () => null }),
}));

const { refreshHistoryAction } = await import("@/app/(app)/history-actions");
const { setBudgetMode } = await import("@/lib/db");
const { ownerStore } = await import("./owner-store");

const MIN = (iso: string) => Math.floor(Date.parse(iso) / 60000);
const rec = (id: string, playedAt: string, durationMs = 60_000) => ({
  trackId: id, name: `Song ${id}`, artist: "Artist", uri: `spotify:track:${id}`, album: null, albumImage: null,
  durationMs, playedAt, contextType: null, contextUri: null,
});
/** n plays one a minute, the first at `startIso`. */
const minutes = (tag: string, n: number, startIso: string) =>
  Array.from({ length: n }, (_, k) => rec(`${tag}${k}`, new Date(Date.parse(startIso) + k * 60_000).toISOString()));

describe("70178: the refresh delta at its boundaries", { shuffle: false }, () => {
  it("a 51st play in the held minute is read on and returned (51 plays, not 50)", async () => {
    await setBudgetMode("freeze");
    const store = ownerStore();
    await store.recordPlays([rec("older", "2026-12-01T00:00:00.000Z")]);
    // Two 20 s plays in the held minute 10:00Z, then 49 plays at 10:01:30-10:49:30Z (none a skip:
    // each ran at least 40% of its length since the play before it).
    const inHeld = [rec("a", "2026-12-01T10:00:10.000Z", 20_000), rec("b", "2026-12-01T10:00:40.000Z", 20_000)];
    expect(await store.recordPlays([...inHeld, ...minutes("n", 49, "2026-12-01T10:01:30.000Z")])).toBe(51);
    const r = await refreshHistoryAction(null, 14, MIN("2026-12-01T10:00:00Z"));
    expect(r.historyBehind).toBe(false);
    expect(r.newPlays?.length).toBe(51);
    expect(r.newPlays?.map((p) => p.name)).toEqual(expect.arrayContaining(["Song a", "Song b"]));
  });

  it("999 plays newer than the held minute fit in one delta", async () => {
    await setBudgetMode("freeze");
    // Held minute 2026-12-03T00:00Z; nothing stored in it; 999 plays from 00:01Z.
    expect(await ownerStore().recordPlays(minutes("k", 999, "2026-12-03T00:01:00.000Z"))).toBe(999);
    const r = await refreshHistoryAction(null, 14, MIN("2026-12-03T00:00:00Z"));
    expect(r.historyBehind).toBe(false);
    expect(r.newPlays?.length).toBe(999);
  });

  it("1,001 plays at or after the held minute (two in it) answer historyBehind", async () => {
    await setBudgetMode("freeze");
    const held = "2026-12-05T00:00:00.000Z";
    const inHeld = [rec("c", "2026-12-05T00:00:10.000Z", 20_000), rec("d", "2026-12-05T00:00:40.000Z", 20_000)];
    expect(await ownerStore().recordPlays([...inHeld, ...minutes("j", 999, "2026-12-05T00:01:30.000Z")])).toBe(1001);
    const r = await refreshHistoryAction(null, 14, MIN(held));
    expect(r.historyBehind).toBe(true);
    expect(r.newPlays).toBeNull();
  });

  // Lane 70344's control: far from every boundary, so it stays green on each mutant above.
  it("control: three plays newer than the held minute come back whole", async () => {
    await setBudgetMode("freeze");
    expect(await ownerStore().recordPlays(minutes("q", 3, "2026-12-07T00:01:00.000Z"))).toBe(3);
    const r = await refreshHistoryAction(null, 14, MIN("2026-12-07T00:00:00Z"));
    expect(r.historyBehind).toBe(false);
    expect(r.newPlays?.map((p) => p.name).sort()).toEqual(["Song q0", "Song q1", "Song q2"]);
  });
});
