// Fixture F1's P3 bodies (lane 71479's PLAN_LANES.md, "Fixture F1", the segment table and today's single
// body), copied byte for byte. Created by lane 71484 for the client's segment modules; lane 71485's builder
// answers against the same bodies. The bodies here leave out `v`, `u`, `seg` and `n`, as the table does;
// f1Segment adds them. Lane 72745 (shape s2): the fourth slot counts from the start to the end's minute, so p3, which
// ended at 00:00:30 after 200 s, carries 170.

/** Each segment's body without `v`, `u`, `seg`, `n` (239, 216 and 121 bytes). */
export const F1_SEGMENT_BODIES = {
  "2026-10":
    '{"images":["https://i.scdn.co/image/b","https://i.scdn.co/image/a"],"albums":["Album Y","Album X"],"sources":[],"tracks":[["Song B","Artist 2",0,0,180000],["Song A","Artist 1",1,1,200000]],"plays":[[0,29891513,-1,180],[1,29891510,-1,200]]}',
  "2026-11":
    '{"images":["https://i.scdn.co/image/a"],"albums":["Album X"],"sources":[],"tracks":[["Song A","Artist 1",0,0,200000],["Song C","Artist 1",0,0,0]],"plays":[[0,29912280,-1,200],[1,29891532,-1,600],[0,29891520,-1,170]]}',
  catalog:
    '{"images":[],"albums":[],"sources":["backfill"],"tracks":[["Song K","Artist 3",-1,-1,240000]],"plays":[[0,29668320,0,0]]}',
} as const;

export type F1Segment = keyof typeof F1_SEGMENT_BODIES;

/** The manifest's play count per segment (n counts skipped plays too: 2026-11 holds p3-p7). */
export const F1_SEGMENT_N: Record<F1Segment, number> = { "2026-10": 2, "2026-11": 5, catalog: 1 };

/** Today's single history body (shape v3) for the same store, 369 bytes. */
export const F1_SINGLE_BODY =
  '{"images":["https://i.scdn.co/image/a","https://i.scdn.co/image/b"],"albums":["Album X","Album Y"],"sources":["backfill"],"tracks":[["Song A","Artist 1",0,0,200000],["Song C","Artist 1",0,0,0],["Song B","Artist 2",1,1,180000],["Song K","Artist 3",-1,-1,240000]],"plays":[[0,29912280,-1],[1,29891532,-1],[0,29891520,-1],[2,29891513,-1],[0,29891510,-1],[3,29668320,0,1]]}';

/** A segment as the route serves it: the table's body plus `v` (`<epoch>.<version>`), `u`, `seg` and `n`. */
export function f1Segment(seg: F1Segment, u: string, version: string, n: number = F1_SEGMENT_N[seg]) {
  return { v: version, u, seg, n, ...JSON.parse(F1_SEGMENT_BODIES[seg]) };
}
