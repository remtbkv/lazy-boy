// Lane 70221 (finding 70156-1, hand mutants M07 and S06 of lane 70156): recordPlays' in-batch reset
// re-opens, besides the successor, every stored play AT the inserted play's timestamp (its
// tie-mates, src/lib/db.ts recordPlays,
// `(played_at = :at AND (context_type IS NULL OR context_type <> 'backfill'))`), because a play
// landing at a stored timestamp can become its tie-mate's predecessor (ties break on track_id in
// recomputeSkipFlags' `ORDER BY p.played_at ASC, p.track_id ASC`, wave-3 F2/F3). Dropping that arm,
// or flipping the tie-break, passed every suite.
//
// Known answer: A ends 10:00; b and a both end 10:05 (200 s songs). Ordered (played_at, track_id),
// a precedes b, so b ran 0 s after a: a skip. a ran 5 min after A: a listen. The verdicts are a
// fact about the timeline, so both delivery orders must give { a: 0, b: 1 }.
//
// Real store (tests/setup.ts), no Spotify; helpers from the adversarial suite.
import { beforeEach, describe, expect, it } from "vitest";
import { isSkip } from "@/lib/skip-rule";
import { ownerStore } from "./owner-store";
import { play, resetStore, verdicts } from "./adversarial/helpers";

const store = ownerStore();
const D = "2026-12-08";
const A = play("A", `${D}T10:00:00.000Z`, 200_000);
const a = play("a", `${D}T10:05:00.000Z`, 200_000);
const b = play("b", `${D}T10:05:00.000Z`, 200_000);

describe("70156-1: a play landing at a stored timestamp re-rules its tie-mate", () => {
  beforeEach(resetStore);

  it("known answer", () => {
    expect(isSkip(A.playedAt, a.playedAt, 200_000)).toBe(0);
    expect(isSkip(a.playedAt, b.playedAt, 200_000)).toBe(1);
  });

  it("control: a lands first, then b", async () => {
    await store.recordPlays([A]);
    await store.recordPlays([a]);
    await store.recordPlays([b]);
    const v = await verdicts();
    expect([v[`a@${a.playedAt}`], v[`b@${b.playedAt}`]]).toEqual([0, 1]);
  });

  it("b lands first, then a: b is re-ruled from its new predecessor a", async () => {
    await store.recordPlays([A]);
    await store.recordPlays([b]);
    expect((await verdicts())[`b@${b.playedAt}`]).toBe(0);
    await store.recordPlays([a]);
    const v = await verdicts();
    expect([v[`a@${a.playedAt}`], v[`b@${b.playedAt}`]]).toEqual([0, 1]);
  });
});
