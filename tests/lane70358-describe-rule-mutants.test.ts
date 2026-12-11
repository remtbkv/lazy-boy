// Lane 70358, a hand-mutant pass over src/lib/ai/rule.ts: one case per one-line mutant that every
// describe test let through (ids R.. in the lane's REPORT.md). Each case is green at local main and
// red on its mutant. Pure validator and restatement calls: no store, no fetch, no model (a fetch
// stub throws, so a case that reached the network would fail).
import { beforeAll, describe, expect, it, vi } from "vitest";
import { restateRule, validateRule, type DescribeRule } from "@/lib/ai/rule";

beforeAll(() => {
  vi.stubGlobal("fetch", () => {
    throw new Error("lane70358: no network in a validator test");
  });
});

function error(input: unknown, text: string): string {
  const v = validateRule(input, text);
  expect(v.kind, JSON.stringify(input)).toBe("invalid");
  return v.kind === "invalid" ? v.error : "";
}
const kind = (input: unknown, text: string) => validateRule(input, text).kind;

describe("70358 the validator's bounds are inclusive where the schema says so", () => {
  it("a play count of at most 0 is a rule: 'songs I haven't played this year' (R01, R12)", () => {
    const never = { source: { kind: "liked" }, filters: [{ type: "plays", max: 0, from: "2026-01-01" }] };
    expect(kind(never, "liked songs I haven't played this year")).toBe("rule");
  });

  it("a limit of 1 and a limit of 500 are rules (R01, R02)", () => {
    expect(kind({ source: { kind: "liked" }, limit: 1 }, "my top liked song")).toBe("rule");
    expect(kind({ source: { kind: "liked" }, limit: 500 }, "500 liked songs")).toBe("rule");
  });

  it("a window of one day is a rule: from and to the same day (R06)", () => {
    const oneDay = { source: { kind: "history" }, filters: [{ type: "plays", min: 1, from: "2026-10-05", to: "2026-10-05" }] };
    expect(kind(oneDay, "songs I played on Oct 5")).toBe("rule");
  });

  it("an exact play count is a rule: min equal to max (R11)", () => {
    const exact = { source: { kind: "history" }, filters: [{ type: "plays", min: 3, max: 3 }] };
    expect(kind(exact, "songs I played exactly 3 times")).toBe("rule");
  });

  it("8 filters are a rule; 4 named playlists are a rule (R17, R19)", () => {
    const eight = Array.from({ length: 8 }, () => ({ type: "liked", in: true }));
    expect(kind({ source: { kind: "history" }, filters: eight }, "songs I played")).toBe("rule");
    const t = "aaa bbb ccc ddd in any of them";
    const four = ["aaa", "bbb", "ccc", "ddd"].map((n) => ({ type: "playlist", name: n, in: true }));
    expect(kind({ source: { kind: "liked" }, filters: four }, t)).toBe("rule");
  });
});

describe("70358 model replies the validator must refuse", () => {
  it("a date with anything after the day (R04)", () => {
    const f = { source: { kind: "liked" }, filters: [{ type: "last_played", from: "2026-10-01T00:00" }] };
    expect(error(f, "liked songs I played since october")).toBe("The rule had a date Lazy Boy can't use.");
  });

  it("a name over 200 characters, even one the user typed whole (R07)", () => {
    const name = "g".repeat(201);
    expect(error({ source: { kind: "playlist", name } }, name)).toBe("The rule's playlist name was too long.");
  });

  it("a first or last played filter with no dates (R14)", () => {
    expect(error({ source: { kind: "liked" }, filters: [{ type: "first_played" }] }, "liked songs I found")).toBe(
      "The rule's date filter had no dates.",
    );
  });

  it("filters that are a short string, not a list: a refusal, not a thrown TypeError (R16)", () => {
    expect(error({ source: { kind: "liked" }, filters: "x" }, "my liked songs")).toBe("The rule's filters weren't a list.");
  });

  it("a playlist source plus 4 playlist filters is 5 named playlists (R18)", () => {
    const t = "aaa bbb ccc ddd eee in any of them";
    const four = ["bbb", "ccc", "ddd", "eee"].map((n) => ({ type: "playlist", name: n, in: true }));
    expect(error({ source: { kind: "playlist", name: "aaa" }, filters: four }, t)).toBe(
      "A description can name at most 4 playlists.",
    );
  });

  it("a playlist filter whose `in` is not a boolean (R22)", () => {
    const f = { source: { kind: "liked" }, filters: [{ type: "playlist", name: "Gym", in: "yes" }] };
    expect(error(f, "liked songs in Gym")).toBe("The rule's playlist filter wasn't true or false.");
  });
});

describe("70358 the restatement the user reads before Create", () => {
  const rule = (f: DescribeRule["filters"][number]): DescribeRule => ({ source: { kind: "history" }, filters: [f], limit: 10 });

  it("min equal to max reads 'exactly' (R23)", () => {
    expect(restateRule(rule({ type: "plays", min: 3, max: 3 }))[1]).toBe("Played exactly 3 times");
  });

  it("min 0 and max 0 reads 'Not played' (R24)", () => {
    expect(restateRule(rule({ type: "plays", min: 0, max: 0, from: "2026-01-01" }))[1]).toBe("Not played since Jan 1, 2026");
  });
});
