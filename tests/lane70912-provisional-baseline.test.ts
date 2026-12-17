// Lane 70912 (seeded properties over src/lib/optimistic-play.ts at ad948dbe) found where the count
// baseline confirms the wrong play; lane 70961 fixes 70912-2 and adds the cases that pin each part
// of the fix. Every case runs the client's own sequence: basePlays is songPlays over the rows on
// screen (den-home.tsx:988), the mint folds the play in with addPlay (den-home.tsx:1010), and each
// refresh reconciles against the server's day rows (den-home.tsx:895). The promise: "Confirmation
// is the count going up — the one signal that actually means 'the sync recorded my play'"
// (optimistic-play.ts:35-36). 70912-1 (a play the screen never had) is Rem's call and not here.
import { describe, expect, it } from "vitest";
import { addPlay, PROVISIONAL_TTL_MS, reconcilePlays, songPlays, type PlayRow, type Provisional } from "@/lib/optimistic-play";

const T0 = Date.parse("2026-12-14T13:00:00.000Z");
const row = (plays: number, at: number, over: Partial<PlayRow> = {}): PlayRow => ({
  id: "t1",
  name: "Song",
  artist: "Artist",
  uri: "spotify:track:t1",
  album: null,
  albumImage: null,
  durationMs: 200_000,
  plays,
  lastPlayed: new Date(at).toISOString(),
  firstPlayed: new Date(T0 - 3_600_000).toISOString(),
  source: null,
  ...over,
});
const other = { id: "t2", name: "Other", artist: "Band", uri: "spotify:track:t2" };
/** The mint as den-home.tsx:988-1010 does it: baseline from the rows on screen, then addPlay. */
function mint(view: PlayRow[], provs: Provisional[], at: number, pending = false, song: Partial<PlayRow> = {}) {
  const r = row(1, at, { ...song, ...(pending ? { pending: true } : {}) });
  const basePlays = songPlays(view, r.name, r.artist);
  return { view: addPlay(view, r), provs: [...provs, { row: r, at, day: "2026-12-14", basePlays, runMs: 180_000 }] };
}

describe("70912-2: a pending play the store never lists blocks the next play's confirmation", () => {
  // Property P4-pending-ttl, seed 4242 case 45, shrunk by hand to two mints: a pending run (the
  // store rules it a skip and never lists it, optimistic-play.ts:12-13) then a real play of the
  // same song 40 s later, whose baseline counts the pending row (1). The store lists the real
  // play; once the pending row's TTL is past, the screen should show the store's 1.
  it("after the pending row's TTL the song shows the store's count", () => {
    let view: PlayRow[] = [];
    let provs: Provisional[] = [];
    ({ view, provs } = mint(view, provs, T0, true)); // pending, basePlays 0
    ({ view, provs } = mint(view, provs, T0 + 40_000)); // real, basePlays 1
    const server = [row(1, T0 + 40_000)]; // the store lists the real play only
    const now = T0 + PROVISIONAL_TTL_MS + 1_000; // the pending row is expired, the real one is not
    const out = reconcilePlays(server, provs, now);
    expect(songPlays(out.rows, "Song", "Artist")).toBe(1);
    expect(out.remaining).toHaveLength(0);
  });
  it("control: inside the pending row's TTL the screen counts both (the documented re-apply)", () => {
    let view: PlayRow[] = [];
    let provs: Provisional[] = [];
    ({ view, provs } = mint(view, provs, T0, true));
    ({ view, provs } = mint(view, provs, T0 + 40_000));
    const out = reconcilePlays([row(1, T0 + 40_000)], provs, T0 + 60_000);
    expect(songPlays(out.rows, "Song", "Artist")).toBe(2);
  });
  // Lane 70961: the same two mints, but a refresh lands after the store lists the real play and
  // before the pending row's TTL, as a visible tab's 2-minute tick does. That refresh used to
  // drop the pending row as confirmed (the count rose past its 0) and keep the real one.
  it("a refresh between the store's listing and the pending row's TTL: then the store's count", () => {
    let view: PlayRow[] = [];
    let provs: Provisional[] = [];
    ({ view, provs } = mint(view, provs, T0, true));
    ({ view, provs } = mint(view, provs, T0 + 40_000));
    const server = [row(1, T0 + 40_000)];
    const mid = reconcilePlays(server, provs, T0 + 120_000);
    expect(songPlays(mid.rows, "Song", "Artist")).toBe(2); // the pending row is still inside its TTL
    // The kept pending row took the real row's baseline: the same count confirms nothing again.
    const again = reconcilePlays(server, mid.remaining, T0 + 200_000);
    expect(songPlays(again.rows, "Song", "Artist")).toBe(2);
    const out = reconcilePlays(server, again.remaining, T0 + PROVISIONAL_TTL_MS + 1_000);
    expect(songPlays(out.rows, "Song", "Artist")).toBe(1);
    expect(out.remaining).toHaveLength(0);
  });
  // Lane 70961: the lowered baseline is kept in `remaining`, so the next refresh, after the
  // expired row has left the list, still confirms the real play when the store lists it.
  it("the lowered baseline outlives the expired row: a later listing confirms the real play", () => {
    let view: PlayRow[] = [];
    let provs: Provisional[] = [];
    ({ view, provs } = mint(view, provs, T0, true));
    ({ view, provs } = mint(view, provs, T0 + 40_000));
    const first = reconcilePlays([], provs, T0 + PROVISIONAL_TTL_MS + 1_000); // nothing listed yet
    expect(songPlays(first.rows, "Song", "Artist")).toBe(1);
    const out = reconcilePlays([row(1, T0 + 40_000)], first.remaining, T0 + PROVISIONAL_TTL_MS + 5_000);
    expect(songPlays(out.rows, "Song", "Artist")).toBe(1);
    expect(out.remaining).toHaveLength(0);
  });
  // Lane 70961: an expired pending row lowers only its own song's baselines.
  it("another song's expired pending row leaves this song's baseline alone", () => {
    let view: PlayRow[] = [row(1, T0 - 600_000)]; // Song already has 1 play today
    let provs: Provisional[] = [];
    ({ view, provs } = mint(view, provs, T0, true, other)); // pending run of Other
    ({ view, provs } = mint(view, provs, T0 + 40_000)); // real play of Song, basePlays 1
    const out = reconcilePlays([row(1, T0 - 600_000)], provs, T0 + PROVISIONAL_TTL_MS + 1_000);
    expect(songPlays(out.rows, "Song", "Artist")).toBe(2); // 1 listed + the unlisted real play
    expect(out.remaining).toHaveLength(1);
  });
  // Lane 70961: an expired REAL (not pending) provisional lowers nothing. With no refresh inside
  // its TTL (a hidden tab), the store may already list it; lowering the next play's baseline
  // then confirmed that play before the store listed it.
  it("an expired real provisional leaves the next play's baseline alone", () => {
    let view: PlayRow[] = [];
    let provs: Provisional[] = [];
    ({ view, provs } = mint(view, provs, T0)); // real, basePlays 0
    ({ view, provs } = mint(view, provs, T0 + 40_000)); // real, basePlays 1
    const out = reconcilePlays([row(1, T0 + 5_000)], provs, T0 + PROVISIONAL_TTL_MS + 1_000); // the first is listed
    expect(songPlays(out.rows, "Song", "Artist")).toBe(2);
    expect(out.remaining).toHaveLength(1);
  });
  // Lane 70961: after the real play's listing hands the first pending row the real row's
  // baseline, that row sits above the second pending row; its expiry lowers only baselines
  // above its own, so the second pending row keeps its place until its own TTL.
  it("an expired pending row lowers only the baselines minted on top of it", () => {
    let view: PlayRow[] = [];
    let provs: Provisional[] = [];
    ({ view, provs } = mint(view, provs, T0, true)); // pending, basePlays 0
    ({ view, provs } = mint(view, provs, T0 + 40_000, true)); // pending, basePlays 1
    ({ view, provs } = mint(view, provs, T0 + 80_000)); // real, basePlays 2
    const server = [row(1, T0 + 80_000)]; // the store lists the real play only
    const mid = reconcilePlays(server, provs, T0 + 120_000);
    expect(songPlays(mid.rows, "Song", "Artist")).toBe(3);
    const out = reconcilePlays(server, mid.remaining, T0 + PROVISIONAL_TTL_MS + 1_000); // the first expired
    expect(songPlays(out.rows, "Song", "Artist")).toBe(2); // the second pending row is inside its TTL
  });
  // Lane 70961: a count rise hands confirmation only to a real row of the same song.
  it("another song's real row is not confirmed by this song's count", () => {
    let view: PlayRow[] = [];
    let provs: Provisional[] = [];
    ({ view, provs } = mint(view, provs, T0, true, other)); // pending run of Other, basePlays 0
    ({ view, provs } = mint(view, provs, T0 + 40_000)); // real play of Song, basePlays 0
    const out = reconcilePlays([row(1, T0, other)], provs, T0 + 60_000); // the store lists Other's run
    expect(songPlays(out.rows, "Other", "Band")).toBe(1);
    expect(songPlays(out.rows, "Song", "Artist")).toBe(1);
  });
  // Lane 70998, finding 70991-3: rule 2 swaps the LOWEST-base unconfirmed real row
  // (optimistic-play.ts:139). A pending play, then two real plays of the song; the store lists one
  // play, which rule 2 presumes is the earliest real play, so that row leaves and the later one
  // stays with its time on screen. Swapping the highest-base row kept the earlier play instead.
  it("a listing confirms the earliest real row: the later play and its time stay", () => {
    let view: PlayRow[] = [];
    let provs: Provisional[] = [];
    ({ view, provs } = mint(view, provs, T0, true)); // pending, basePlays 0
    ({ view, provs } = mint(view, provs, T0 + 40_000)); // real, basePlays 1
    ({ view, provs } = mint(view, provs, T0 + 80_000)); // real, basePlays 2
    const out = reconcilePlays([row(1, T0 + 40_000)], provs, T0 + 100_000);
    expect(songPlays(out.rows, "Song", "Artist")).toBe(3);
    const real = out.remaining.filter((p) => !p.row.pending);
    expect(real.map((p) => p.at)).toEqual([T0 + 80_000]);
    expect(out.rows[0].lastPlayed).toBe(new Date(T0 + 80_000).toISOString());
  });
});

// Rule 1 (optimistic-play.ts:109-111): "lower each of those by one per such expiry".
// Finding 71252-3 (KO1 of lane 71252's kills/k71252-optimistic.test.ts), added by lane 71301.
describe("71252 KO1: two expired pending rows each lower the baseline minted on top of them", () => {
  it("pending, pending, real; the store lists the real play only; after both pending TTLs the song shows the store's 1", () => {
    let view: PlayRow[] = [];
    let provs: Provisional[] = [];
    ({ view, provs } = mint(view, provs, T0, true)); // pending, basePlays 0
    ({ view, provs } = mint(view, provs, T0 + 40_000, true)); // pending, basePlays 1
    ({ view, provs } = mint(view, provs, T0 + 200_000)); // real, basePlays 2
    const now = T0 + 40_000 + PROVISIONAL_TTL_MS + 1_000; // both pending rows expired, the real one not
    const out = reconcilePlays([row(1, T0 + 200_000)], provs, now);
    expect(songPlays(out.rows, "Song", "Artist")).toBe(1);
    expect(out.remaining).toHaveLength(0);
  });
});
