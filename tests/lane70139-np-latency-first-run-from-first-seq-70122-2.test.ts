// Lane 70139 (finding 70122-2): np-latency's main reads client_metrics from `ts >= since`, so a
// tab whose page load began before the cut arrives with its first run's head missing. No beacon
// was lost, so seqGaps must count that run from its first seen seq. Gaps inside the run, and a
// reload's run (which counts from 1 again), still count.
import { describe, expect, it } from "vitest";
import { seqGaps } from "../scripts/np-latency.mjs";

const ts = (i: number) => new Date(Date.UTC(2026, 11, 1, 0, i)).toISOString();
const beacon = (i: number, seq: number, session = "s1") => ({ ts: ts(i), session, meta: `pv:ab12cd34|path=poll|kind=skip|seq=${seq}` });
const rows = Array.from({ length: 60 }, (_, i) => beacon(i, i + 1));

describe("lane 70139: np-latency seqGaps on main's window", () => {
  it("control: the whole page load counts 0; one lost beacon counts 1; a reload's run counts from 1", () => {
    expect(seqGaps(rows)).toEqual({ sessions: 1, missing: 0 });
    expect(seqGaps(rows.filter((r) => !r.meta.endsWith("seq=50")))).toEqual({ sessions: 1, missing: 1 });
    // The tab reloads at minute 60; the new page's seq 1-2 are lost, 3-4 arrive.
    expect(seqGaps([...rows, beacon(60, 3), beacon(61, 4)])).toEqual({ sessions: 1, missing: 2 });
  });

  it("a page load that began before --since counts no beacon missing", () => {
    const since = ts(40); // main: WHERE ts >= since
    const inWindow = rows.filter((r) => r.ts >= since);
    expect(inWindow.length).toBe(20);
    expect(seqGaps(inWindow)).toEqual({ sessions: 1, missing: 0 });
    // A beacon lost after the cut still counts.
    expect(seqGaps(inWindow.filter((r) => !r.meta.endsWith("seq=50")))).toEqual({ sessions: 1, missing: 1 });
  });
});
