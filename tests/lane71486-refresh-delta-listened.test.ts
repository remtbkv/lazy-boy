// Lane 71486 (P3c): the refresh delta carries each new play's listened seconds, so a patched play is
// [t, m, s, 0, listenedS] like a merged month play (PLAN_LANES.md "71486"; Codex review item 12: the delta selects
// listened_ms, keeps a pending play pending, leaves catalog rows out, and the manifest comes back on request and on
// historyBehind so Home can replace the segments that moved). Item 15's below-cap predecessor: a skipped play is the
// next play's predecessor, so p5 listened 120 s (from skipped p4), not 150 s (from p3). Item 14 (71484's half): the
// "From" lookup is built once per payload, shared by buildDays and buildDay.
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
const { rawClient, resetStore } = await import("./adversarial/helpers");
const { patchHistoryPayload } = await import("@/lib/history-patch");
const { buildDay, buildDays } = await import("@/lib/history-days");
const { f1Record, f1CatalogSql } = await import("./fixtures/history-f1");

const MIN = (isoZ: string) => Math.floor(Date.parse(isoZ) / 60000);
const EMPTY = { images: [], albums: [], sources: [], tracks: [], plays: [] };

// F1's p3 and p4, and p5 moved to 00:03:00: 150 s after p3, 120 s after skipped p4, both under tC's 10-min cap.
// Each case starts from an empty store (the run is shuffled with --sequence.shuffle too).
async function seed() {
  await resetStore();
  await setBudgetMode("freeze");
  const p5 = { ...f1Record("p5"), playedAt: "2026-11-01T00:03:00.000Z" };
  await ownerStore().recordPlays([f1Record("p3"), f1Record("p4"), p5]);
}

describe("71486: the refresh delta and the patched play", () => {
  it("p5 after a skipped p4 listened 120 s (gap from p4), and the patch writes [t, m, s, 0, 120]", async () => {
    await seed();
    const r = await refreshHistoryAction(null, 14, MIN("2026-11-01T00:00:30Z"));
    expect(r.ok).toBe(true);
    const rows = r.newPlays ?? [];
    // p4 is skipped and stays out; p5 first (newest).
    expect(rows.map((x) => x.name)).toEqual(["Song C", "Song A"]);
    expect(rows[0].listenedMs).toBe(120_000);
    const patched = patchHistoryPayload(EMPTY, rows);
    expect(patched.plays[0]).toEqual([0, MIN("2026-11-01T00:03:00Z"), -1, 0, 120]);
  });

  it("a catalog row stamped inside the delta's window is not a new play", async () => {
    await seed();
    const [track, play] = f1CatalogSql();
    await (await rawClient()).batch(
      [track, { ...play, args: [play.args[0], "2026-11-01T00:04:00.000Z"] }],
      "write",
    );
    const r = await refreshHistoryAction(null, 14, MIN("2026-11-01T00:00:30Z"));
    expect((r.newPlays ?? []).map((x) => x.name)).not.toContain("Song K");
  });

  it("the manifest comes back when asked for, read after the delta, and not otherwise", async () => {
    await seed();
    const store = ownerStore();
    const plain = await refreshHistoryAction(null, 14, MIN("2026-11-01T00:00:30Z"));
    expect(plain.manifest).toBeUndefined();
    const asked = await refreshHistoryAction(null, 14, MIN("2026-11-01T00:00:30Z"), true);
    expect(asked.manifest).toEqual(await store.getHistoryManifest());
    expect(asked.manifest?.segments.map(([s, , n]) => [s, n])).toEqual([["2026-11", 3]]);
  });

  it("historyBehind brings the manifest without being asked", async () => {
    await resetStore();
    await setBudgetMode("freeze");
    const store = ownerStore();
    const rec = (i: number, playedAt: string) => ({
      trackId: `t${i}`, name: `Song ${i}`, artist: "Artist", uri: `spotify:track:t${i}`, album: null, albumImage: null,
      durationMs: 60_000, playedAt, contextType: null, contextUri: null,
    });
    const plays = Array.from({ length: 1001 }, (_, k) =>
      rec(k, new Date(Date.parse("2026-12-01T01:00:00.000Z") + k * 60_000).toISOString()),
    );
    await store.recordPlays(plays);
    const r = await refreshHistoryAction(null, 14, MIN("2026-12-01T00:00:00Z"));
    expect(r.historyBehind).toBe(true);
    expect(r.manifest).toEqual(await store.getHistoryManifest());
  });
});

describe("71486: the widened patch", () => {
  const row = (lastPlayed: string, listenedMs?: number | null) => ({
    name: "Song A", artist: "Artist 1", album: null, albumImage: null, durationMs: 200_000, lastPlayed, source: null,
    ...(listenedMs === undefined ? {} : { listenedMs }),
  });
  // Lane 72733 (review of lane 72720, item 6): it was [t, m, s, 0], with no listened seconds, so it stayed filed by its
  // end; it now takes the run the store gives a play with no predecessor, the song's length (200 s here).
  it("a pending play (listened_ms NULL) is patched as [t, m, s, 0, the song's length in seconds]", () => {
    const p = patchHistoryPayload(EMPTY, [row("2026-11-15T10:00:00.000Z", null)]);
    expect(p.plays).toEqual([[0, MIN("2026-11-15T10:00:00Z"), -1, 0, 200]]);
  });
  it("a row without the field (the old delta) keeps the three-slot play", () => {
    const p = patchHistoryPayload(EMPTY, [row("2026-11-15T10:00:00.000Z")]);
    expect(p.plays).toEqual([[0, MIN("2026-11-15T10:00:00Z"), -1]]);
  });
  it("the seconds back to the start round up, to the start's whole second (lane 72745)", () => {
    const p = patchHistoryPayload(EMPTY, [row("2026-11-15T10:00:00.000Z", 199_400)]);
    expect(p.plays[0][4]).toBe(200);
  });
});

describe("71486, Codex item 14: one source lookup per payload", () => {
  it("buildDay after buildDays on the same payload reads only the day's plays and the probes", () => {
    const N = 256;
    const base = MIN("2026-01-01T12:00:00Z");
    const raw = Array.from({ length: N }, (_, k) => [k % 7, base + (N - 1 - k) * 1440, -1] as [number, number, number]);
    let reads = 0;
    const plays = new Proxy(raw, {
      get(t, k, r) {
        if (typeof k === "string" && /^\d+$/.test(k)) reads++;
        return Reflect.get(t, k, r);
      },
    });
    const hist = {
      images: [], albums: [], sources: [],
      tracks: Array.from({ length: 7 }, (_, k) => [`Song ${k}`, "Artist", -1, -1, 200_000] as [string, string, number, number, number]),
      plays,
    };
    const days = buildDays(hist, 0);
    reads = 0;
    const day = "2026-03-01";
    const got = buildDay(hist, day, 0);
    expect(got.rows).toEqual(days.rows.get(day));
    // One play on the day, two binary searches over 256 plays: far under a second full pass.
    expect(reads).toBeLessThan(2 * Math.ceil(Math.log2(N)) + 8);
  });
});
