// Lane 71731 (lane 71714's finding, decision 28): the per-user share brakes nobody while the app's
// pool for the quota day is under 85% of 426 (362.1 calls). Past that bar a user brakes once their
// own count reaches a cap that starts at their fair share (426 ÷ N) at the bar and falls to 0 at
// 426, so the heaviest brake first and the lightest last; at 426 everyone moves to 30 (unchanged).
import { describe, expect, it } from "vitest";
import { APP_DAILY_BUDGET, brakeMode, SHARE_POOL_BAR, SHARE_POOL_FRACTION } from "@/lib/brake";

const mode = (mine: number, total: number, users: number) => brakeMode({ mine, total, users, on: true });

describe("the bar: 85% of the app's 426", () => {
  it("is 362.1 calls, so 362 is under it and 363 past it", () => {
    expect(SHARE_POOL_FRACTION).toBe(0.85);
    expect(SHARE_POOL_BAR).toBeCloseTo(362.1, 9);
    expect(SHARE_POOL_BAR).toBeLessThan(APP_DAILY_BUDGET);
  });
});

describe("under the bar everyone stays on two-minute harvests", () => {
  it("Rem at 170 beside two friends at 40 (pool 250 of 426, share 142)", () => {
    expect(mode(170, 250, 3)).toBe("normal");
    expect(mode(40, 250, 3)).toBe("normal");
  });

  it("five users at 70 each (pool 350, share 85.2)", () => {
    expect(mode(70, 350, 5)).toBe("normal");
  });

  it("Rem at 170 beside four friends at 45 (pool 350, share 85.2)", () => {
    expect(mode(170, 350, 5)).toBe("normal");
    expect(mode(45, 350, 5)).toBe("normal");
  });

  it("Rem at 213 beside one friend at 100 (pool 313, share 213)", () => {
    expect(mode(213, 313, 2)).toBe("normal");
  });

  it("even one user far past the fair share, while the pool sits at 362", () => {
    expect(mode(250, 362, 3)).toBe("normal");
  });
});

describe("past the bar the heaviest brake first and the lightest last (N = 3, counts 250, 81, 33)", () => {
  it("at 363 only the heaviest, who is past the fair share of 142", () => {
    expect(mode(250, 363, 3)).toBe("share");
    expect(mode(81, 363, 3)).toBe("normal");
    expect(mode(33, 363, 3)).toBe("normal");
  });

  it("the middle user at 390 (cap 80.0), not at 389 (cap 82.2)", () => {
    expect(mode(81, 389, 3)).toBe("normal");
    expect(mode(81, 390, 3)).toBe("share");
    expect(mode(33, 390, 3)).toBe("normal");
  });

  it("the lightest at 412 (cap 31.1), not at 411 (cap 33.3)", () => {
    expect(mode(33, 411, 3)).toBe("normal");
    expect(mode(33, 412, 3)).toBe("share");
  });

  it("everyone to 30-minute batches at 426, as before", () => {
    for (const mine of [250, 81, 33, 0]) expect(mode(mine, 426, 3)).toBe("all");
  });

  it("at any pool total, a heavier user is braked whenever a lighter one is, and a braked user stays braked as the pool rises", () => {
    for (const users of [2, 3, 5]) {
      for (let total = 363; total < APP_DAILY_BUDGET; total++) {
        for (let mine = 0; mine < 300; mine++) {
          if (mode(mine, total, users) === "share") {
            expect(mode(mine + 1, total, users)).toBe("share");
            expect(mode(mine, total + 1, users)).not.toBe("normal");
          }
        }
      }
    }
  });
});

describe("a pool back under the bar releases", () => {
  it("the same user braked at 400 is normal at 362 and at the next quota day's 0", () => {
    expect(mode(250, 400, 3)).toBe("share");
    expect(mode(250, 362, 3)).toBe("normal");
    expect(mode(0, 0, 3)).toBe("normal");
  });
});
