// Known answers for the friend link's consent rule (docs/FRIENDS.md §2): linkStep is the whole state
// machine, every (state, actor, op) cell; app-db.ts's statements encode the same rule.
import { describe, expect, it } from "vitest";
import { codeFrom, friendName, isCodeShape, linkStep, normalizeCode, type LinkOp, type LinkState } from "@/lib/friends/links";

const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const OPS: LinkOp[] = ["redeem", "accept", "decline", "cancel", "unlink"];
const STATES: [string, LinkState][] = [
  ["none", null],
  ["pending, A asked", { state: "pending", asker: A }],
  ["linked", { state: "linked", asker: A }],
];

// The table, from the spec: [state, actor, op] → next state ("refused" otherwise).
const EXPECT: Record<string, LinkState | "refused"> = {
  "none|A|redeem": { state: "pending", asker: A },
  "none|B|redeem": { state: "pending", asker: B },
  "pending, A asked|B|accept": { state: "linked", asker: A },
  "pending, A asked|B|decline": null,
  "pending, A asked|A|cancel": null,
  "linked|A|unlink": null,
  "linked|B|unlink": null,
};

describe("linkStep", () => {
  for (const [label, cur] of STATES) {
    for (const [actorName, actor, other] of [["A", A, B], ["B", B, A]] as const) {
      for (const op of OPS) {
        const cell = `${label}|${actorName}|${op}`;
        const want = cell in EXPECT ? EXPECT[cell] : "refused";
        it(`${label}: ${actorName} ${op} → ${want === "refused" ? "refused" : JSON.stringify(want)}`, () => {
          const r = linkStep(cur, actor, other, op);
          if (want === "refused") expect(r.ok).toBe(false);
          else expect(r).toEqual({ ok: true, next: want });
        });
      }
    }
  }

  it("a person can never link with themselves", () => {
    for (const op of OPS) expect(linkStep(null, A, A, op).ok).toBe(false);
  });

  it("only a linked pair sees anything of each other", () => {
    expect(linkStep({ state: "linked", asker: A }, A, B, "unlink")).toEqual({ ok: true, next: null });
    expect(linkStep({ state: "pending", asker: A }, A, B, "accept")).toEqual({ ok: false, why: "own-request" });
  });
});

describe("friend codes", () => {
  it("are 10 Crockford base32 characters from the random bytes", () => {
    const c = codeFrom(new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 31]));
    expect(c).toBe("012345678Z");
    expect(codeFrom(new Uint8Array(10).fill(31))).toBe("ZZZZZZZZZZ");
    expect(codeFrom(new Uint8Array(10).fill(0))).toBe("0000000000");
    expect(isCodeShape(codeFrom(new Uint8Array(10).fill(200)))).toBe(true);
  });

  it("normalize what a person types: case, spaces, dashes, and the letters Crockford reads as digits", () => {
    expect(normalizeCode(" abcd-efgh jk ")).toBe("ABCDEFGHJK");
    expect(normalizeCode("o0il1ABCDE")).toBe("00111ABCDE");
    expect(normalizeCode("short")).toBeNull();
    expect(normalizeCode("ABCDEFGHJKX")).toBeNull();
    expect(normalizeCode("ABCDEFGHJU")).toBeNull(); // U is not in the alphabet
  });
});

describe("friendName", () => {
  it("trims, drops control and format characters, caps at 40, refuses empty", () => {
    expect(friendName("  Rem  ")).toBe("Rem");
    expect(friendName("Re\u0000m\u202e")).toBe("Rem");
    expect(friendName("x".repeat(60))).toBe("x".repeat(40));
    expect(friendName("   ")).toBeNull();
    expect(friendName(42 as unknown as string)).toBeNull();
  });
});
