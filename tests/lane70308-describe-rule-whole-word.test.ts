// Lane 70308, finding 70291-3: a name in the rule (a playlist's name, a text filter's value, a
// "played from" context) must be a whole-word span of what the user typed, 3 or more characters,
// so the model can copy a span the user typed but cannot carve one out of a word ("ym" of "Gym")
// or pick a short scrap ("in"). Known answers for validateRule, with controls that stay green.
import { describe, expect, it } from "vitest";
import { validateRule } from "@/lib/ai/rule";

const NOT_TYPED = (what: string) => `The rule's ${what} isn't in what you typed, so Lazy Boy won't look for it.`;
const TOO_SHORT = (what: string) => `The rule's ${what} was too short for Lazy Boy to look for.`;

const notIn = (name: string) => ({ source: { kind: "liked" }, filters: [{ type: "playlist", name, in: false }] });
const from = (name: string) => ({ source: { kind: "playlist", name } });

function error(input: unknown, text: string): string {
  const v = validateRule(input, text);
  expect(v.kind, JSON.stringify(input)).toBe("invalid");
  return v.kind === "invalid" ? v.error : "";
}

describe("70308 refused: a fragment of the typed words", () => {
  const TEXT = "my liked songs, not the ones in Gym";

  it("a mid-word fragment of a typed name", () => {
    expect(error(notIn("ym"), TEXT)).toBe(TOO_SHORT("playlist name"));
    expect(error(notIn("Gy"), TEXT)).toBe(TOO_SHORT("playlist name"));
  });

  it("a 2-character whole word", () => {
    expect(error(notIn("in"), TEXT)).toBe(TOO_SHORT("playlist name"));
  });

  it("a 3+ character span that starts or ends inside a word", () => {
    const t = "songs from my Gymnasium playlist";
    expect(error(from("Gym"), t)).toBe(NOT_TYPED("playlist name"));
    expect(error(from("nasium"), t)).toBe(NOT_TYPED("playlist name"));
    expect(error(from("songs fr"), t)).toBe(NOT_TYPED("playlist name"));
    expect(error(from("ngs from my"), t)).toBe(NOT_TYPED("playlist name"));
  });

  it("a fragment as a text filter's value or a plays context", () => {
    const t = "songs by Kalinda Vos I played from Workout";
    const text = { source: { kind: "liked" }, filters: [{ type: "text", field: "artist", match: "contains", value: "alind" }] };
    expect(error(text, t)).toBe(NOT_TYPED("text"));
    const ctx = { source: { kind: "history" }, filters: [{ type: "plays", min: 1, context: "orko" }] };
    expect(error(ctx, t)).toBe(NOT_TYPED("“played from”"));
  });
});

describe("70308 control: a name typed whole still resolves", () => {
  it("a 3-letter playlist name typed as a word", () => {
    expect(validateRule(notIn("Gym"), "my liked songs, not the ones in Gym").kind).toBe("rule");
    // Case and spacing fold as before; punctuation next to the word is a boundary.
    expect(validateRule(from("GYM"), "songs from gym's  list").kind).toBe("rule");
    expect(validateRule(from("gym"), "(Gym) songs").kind).toBe("rule");
  });

  it("a multi-word name typed whole, in each field that holds one", () => {
    const t = "songs by Kalinda Vos in Late  Night Drive I played from Sunday Morning";
    expect(validateRule(from("late night drive"), t).kind).toBe("rule");
    const v = validateRule(
      {
        source: { kind: "history" },
        filters: [
          { type: "playlist", name: "Late Night Drive", in: true },
          { type: "text", field: "artist", match: "contains", value: "Kalinda Vos" },
          { type: "plays", min: 1, context: "sunday morning" },
        ],
      },
      t,
    );
    expect(v.kind).toBe("rule");
  });

  it("a name that is the whole text, or appears mid-word first and whole later", () => {
    expect(validateRule(from("Gym"), "Gym").kind).toBe("rule");
    expect(validateRule(from("Gym"), "Gymnasium, no, just Gym").kind).toBe("rule");
  });
});

// Lane 70391, finding 70309-3: one case for each hand mutant of the 70309 review that every
// related test let through (H308a, H308b, H308c).
describe("70309-3: the floor, digits as word characters, a name that starts with punctuation", () => {
  it("the floor counts the match form's code points, not the raw string (H308a)", () => {
    // "  in  " is 6 UTF-16 units but "in" in match form; "🔥🔥" is 4 units but 2 code points.
    expect(error(notIn("  in  "), "my liked songs, not the ones in Gym")).toBe(TOO_SHORT("playlist name"));
    expect(error(from("🔥🔥"), "songs from my 🔥🔥 playlist")).toBe(TOO_SHORT("playlist name"));
  });

  it("a digit next to a name is part of its word, so a fragment beside digits is refused (H308b)", () => {
    expect(error(from("mix"), "songs from mix2024")).toBe(NOT_TYPED("playlist name"));
    expect(error(from("mix"), "songs from 2024mix")).toBe(NOT_TYPED("playlist name"));
  });

  it("a name that starts with punctuation right after a word is accepted (H308c)", () => {
    expect(validateRule(from("'s list"), "songs from gym's list").kind).toBe("rule");
  });
});

// Lane 70417, findings 70400-2 and 70400-3: one case for each hand mutant of the 70400 review
// that the cases above let through (HM2, HM3).
describe("70400-2, 70400-3: a name that ends with punctuation, combining marks as word characters", () => {
  it("a name that ends with punctuation right before a word is accepted (HM2, the mirror of H308c)", () => {
    expect(validateRule(from("gym!"), "songs from gym!mix").kind).toBe("rule");
  });

  it("a fragment that stops before a combining mark is refused (HM3)", () => {
    // Devanagari: "गान" carved from "गाना", the next code point a vowel sign (\p{Mc}).
    expect(error(from("गान"), "मेरा गाना सुनो")).toBe(NOT_TYPED("playlist name"));
  });

  // Lane 70440, finding 70420-2: the case above cuts before a mark (WORD_START); this one ends
  // on a mark, so it holds WORD_END's \p{M}.
  it("a fragment that ends in a combining mark, carved from a longer word, is refused", () => {
    // "गाना" ends in the vowel sign ा (\p{Mc}); in "गानावाला" the next code point is the letter व.
    expect(error(from("गाना"), "मेरा गानावाला सुनो")).toBe(NOT_TYPED("playlist name"));
  });
});
