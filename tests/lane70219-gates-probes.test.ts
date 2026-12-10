// Lane 70219 (from lane 70177's hand-mutant probe, findings 70177-2, 70177-3, 70177-4): known
// answers in three pure gates, by literal time, never through the module's own constant.
//   - 70177-2, health.ts: the daily stamp's bar is 26 hours ("no verdict in the last 26 hours");
//     tests/isolation/health.test.ts reads DAILY_STALE_MS back, so a 48 h bar passed it.
//   - 70177-3, capture-health.ts: the banner's age text (floor to whole hours, days from 48 h,
//     floor to whole days) and a stamp a little ahead of this instance's clock (clamped to 0).
//     The banner strings are today's text, pinned whole; 70121-3's wording is Rem's to change.
//   - 70177-4, harvest-gate.ts: the backstop is an hour (capture-health.ts "the harvest gate
//     runs one at least hourly ... two hours without one means capture stopped"); both existing
//     suites read HARVEST_BACKSTOP_MS back, so a 2 h backstop passed them.
// Each case passes at main and fails on its finding's mutant; each carries a control on the
// other side of the bar.
import { describe, expect, it } from "vitest";
import { healthVerdict } from "@/lib/health";
import { captureHealth, captureHealthMessage } from "@/lib/capture-health";
import { shouldHarvest } from "@/lib/harvest-gate";

const H = 3_600_000;
const MIN = 60_000;

describe("health: the daily chores' stamp", () => {
  const base = {
    isolationEvents: 0,
    ownerCapture: { ok: true, staleForMs: MIN, reason: null },
    dailyAgeMs: 0,
    quotaAhead: false,
    budgetMode: "normal" as const,
    meterAgeMs: 0,
  };
  it("a stamp 27 hours old is red (the bar is 26 hours)", () => {
    expect(healthVerdict({ ...base, dailyAgeMs: 27 * H }).reasons).toEqual(["daily"]);
    expect(healthVerdict({ ...base, dailyAgeMs: 25 * H }).ok).toBe(true);
  });
});

describe("capture health: the banner's age", () => {
  const stale = (ms: number) => captureHealthMessage({ ok: false, staleForMs: ms, reason: "stale" });
  it("counts whole hours down: 2 h 40 min is 2 h", () => {
    expect(stale(2 * H + 40 * MIN)).toBe("History capture stopped 2 h ago — check the Zenbook pinger.");
  });
  it("switches to days at 48 hours: 47 h stays hours, 48 h is 2 days", () => {
    expect(stale(47 * H)).toBe("History capture stopped 47 h ago — check the Zenbook pinger.");
    expect(stale(48 * H)).toBe("History capture stopped 2 days ago — check the Zenbook pinger.");
  });
  it("counts whole days down: 71 hours is 2 days", () => {
    expect(stale(71 * H)).toBe("History capture stopped 2 days ago — check the Zenbook pinger.");
  });
  it("a last_sync a few ms ahead of this instance's clock reads as 0 h, never negative", () => {
    const NOW = Date.parse("2026-12-10T10:00:00Z");
    const h = captureHealth(NOW, new Date(NOW + 5).toISOString(), false);
    expect(h.staleForMs).toBe(0);
    expect(captureHealthMessage(h)).toBe(
      "History capture stopped 0 h ago — Spotify is signed out. Sign in again.",
    );
  });
});

describe("harvest gate: the hourly backstop", () => {
  it("an idle store with the tail closed harvests 61 minutes after its last harvest", () => {
    const T = 1_000_000_000;
    expect(shouldHarvest({ lastActive: T - 10 * MIN, lastHarvest: T }, false, T + 59 * MIN)).toBe(false);
    expect(shouldHarvest({ lastActive: T - 10 * MIN, lastHarvest: T }, false, T + 61 * MIN)).toBe(true);
  });
});
