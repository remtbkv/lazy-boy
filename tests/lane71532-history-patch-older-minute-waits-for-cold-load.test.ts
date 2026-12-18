// Lane 71532, finding 70880-1 (decided by lane 71590, DECIDED.md: qualify history-patch.ts's header, doc only).
// Known answer pinning today's behavior so the header and the code stay matched: a play that lands mid-visit in a
// minute OLDER than the payload's newest held minute is not in refreshHistoryAction's delta (history-actions.ts,
// `rows.filter((r) => minuteOf(r) >= sinceMinute)`), so the patched payload lacks it until the next cold load, whose
// rebuilt payload holds it. Case from lane 70880's fixed-seed test. If the delta starts carrying such a play, this
// test fails: update the src/lib/history-patch.ts header with it.
// Real lib code over the throwaway local store (tests/setup.ts); the gate and the Spotify client are stand-ins, and
// freeze mode keeps the harvest off.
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
const { play, resetStore } = await import("./adversarial/helpers");
const { patchHistoryPayload } = await import("@/lib/history-patch");
type HistoryPayloadShape = import("@/lib/history-patch").HistoryPayloadShape;

const named = (h: HistoryPayloadShape) => h.plays.map(([t, m]) => [h.tracks[t][0], m]);
const MIN = (isoZ: string) => Math.floor(Date.parse(isoZ) / 60000);

describe("70880-1: a play landed below the held head minute waits for the next cold load", () => {
  it("is missing from the patched payload and present in the rebuilt one", async () => {
    await resetStore();
    await setBudgetMode("freeze");
    const store = ownerStore();
    await store.recordPlays([play("a", "2026-12-10T05:00:30.000Z", null)]);
    const held = (await store.getHistoryIndex(null)) as HistoryPayloadShape;
    // Lands after the payload was built, two minutes below its head (a late sync or the backstop replay).
    await store.recordPlays([play("b", "2026-12-10T04:58:10.000Z", null)]);
    const r = await refreshHistoryAction(null, 14, held.plays[0][1]);
    expect(r.ok).toBe(true);
    const patched = patchHistoryPayload(held, r.newPlays ?? []);
    expect(named(patched)).toEqual([["Song a", MIN("2026-12-10T05:00:30Z")]]);
    // The next cold load's payload holds both.
    const cold = (await store.getHistoryIndex(null)) as HistoryPayloadShape;
    expect(named(cold)).toEqual([
      ["Song a", MIN("2026-12-10T05:00:30Z")],
      ["Song b", MIN("2026-12-10T04:58:10Z")],
    ]);
  });
});
