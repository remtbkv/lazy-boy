// Lane 71533 (finding 70146-9, decided by lane 71590: subtract each session's median ts_delta
// before the 1 s rule). NOW_PLAYING_2S §4.1 (branch plan/0136_nowplay_2s) excludes a change
// whose |ts_delta| > 1 s from the bound. On the poll path ts_delta carries the browser's clock
// skew, so the rule as written would drop every row of a skewed browser; main's summarize applied
// no rule and kept every row. Known answer: a browser 5 s off keeps its three consistent rows and
// loses the one 4 s off its own median; an unskewed session loses its 1.5 s row; a row with no
// ts_delta is kept.
import { describe, expect, it } from "vitest";
import { summarize } from "../scripts/np-latency.mjs";

const row = (session: string, value: number, kind: string, tsDelta: string) => ({
  ts: "2026-12-18T00:00:00Z",
  session,
  event: "np-change",
  value,
  meta: `pv:ab12cd34|path=poll|kind=${kind}|p_new=400|rtt=300|render=30|lag=0|ts_delta=${tsDelta}|seq=1`,
});

describe("70146-9: the 1 s ts_delta rule runs on each session's median-subtracted delta", () => {
  it("a skewed browser keeps its consistent rows; each session drops only its outlier", () => {
    const rows = [
      row("skewed", 700, "skip", "5000"),
      row("skewed", 800, "skip", "5100"),
      row("skewed", 900, "skip", "4900"),
      row("skewed", 20_000, "skip", "9000"),
      row("plain", 600, "natural", "0"),
      row("plain", 650, "natural", "100"),
      row("plain", 15_000, "natural", "1500"),
      row("plain", 640, "natural", ""),
    ];
    expect(summarize(rows)).toEqual([
      { path: "poll", kind: "natural", n: 3, p50: 640, p95: 650, max: 650 },
      { path: "poll", kind: "skip", n: 3, p50: 800, p95: 900, max: 900 },
    ]);
  });
  it("the rule as written (no median) would have dropped all four rows of the skewed browser", () => {
    const skewed = [row("s", 700, "skip", "5000"), row("s", 800, "skip", "5100"), row("s", 900, "skip", "4900")];
    expect(summarize(skewed)).toEqual([{ path: "poll", kind: "skip", n: 3, p50: 800, p95: 900, max: 900 }]);
  });
});
