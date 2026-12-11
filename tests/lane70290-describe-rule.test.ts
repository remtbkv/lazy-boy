// Lane 70290, "Describe a playlist": the closed rule schema (invariant 2). The model's tool input
// is a CANDIDATE: validateRule refuses unknown fields, operators and types, out-of-range numbers,
// impossible dates, and any name the user did not type, each with a plain sentence. Known
// answers for the validator, the code-written restatement and the code-derived default name.
import { describe, expect, it } from "vitest";
import {
  DEFAULT_LIMIT,
  MAX_LIMIT,
  RULE_TOOL,
  defaultPlaylistName,
  restateRule,
  validateRule,
  type DescribeRule,
} from "@/lib/ai/rule";

const TEXT = "songs I played most in October that aren't in Gym, by Kalinda Vos";

const good = {
  source: { kind: "history" },
  filters: [
    { type: "plays", min: 1, from: "2026-10-01", to: "2026-10-31" },
    { type: "playlist", name: "Gym", in: false },
    { type: "text", field: "artist", match: "contains", value: "kalinda vos" },
  ],
  sort: { by: "plays", order: "desc" },
  limit: 50,
};

function invalid(input: unknown, text = TEXT): string {
  const v = validateRule(input, text);
  expect(v.kind, JSON.stringify(input)).toBe("invalid");
  return v.kind === "invalid" ? v.error : "";
}

describe("70290 validateRule: known answers", () => {
  it("accepts a well-formed rule and returns it with the limit kept", () => {
    const v = validateRule(good, TEXT);
    expect(v).toEqual({ kind: "rule", rule: good });
  });

  it("fills the default limit and an empty filter list", () => {
    const v = validateRule({ source: { kind: "liked" } }, "my liked songs");
    expect(v).toEqual({ kind: "rule", rule: { source: { kind: "liked" }, filters: [], limit: DEFAULT_LIMIT } });
  });

  it("answers unsupported with the user's word, and nothing else may ride along", () => {
    expect(validateRule({ unsupported: { asked_for: "energy" } }, "high energy songs")).toEqual({
      kind: "unsupported",
      askedFor: "energy",
    });
    // A reason that is not the user's own word is not quoted back.
    expect(validateRule({ unsupported: { asked_for: "tempo" } }, "songs for running")).toEqual({
      kind: "unsupported",
      askedFor: null,
    });
    invalid({ unsupported: { asked_for: "energy" }, source: { kind: "liked" } }, "high energy songs");
    invalid({ unsupported: { asked_for: "" } }, "x");
  });

  it("refuses unknown fields at every level", () => {
    // "sql" is not in TEXT, so the key the model wrote is not quoted (finding 70291-2).
    expect(invalid({ ...good, sql: "DROP TABLE plays" })).toBe("The rule had a field Lazy Boy doesn't know.");
    invalid({ ...good, source: { kind: "liked", owner: "someone" } });
    invalid({ ...good, filters: [{ type: "duration", min_seconds: 60, energy: 0.9 }] });
    invalid({ ...good, sort: { by: "plays", order: "desc", nulls: "first" } });
  });

  it("refuses unknown kinds, types, fields, operators and sort keys", () => {
    invalid({ ...good, source: { kind: "friends" } });
    invalid({ ...good, filters: [{ type: "energy", min: 0.5 }] });
    invalid({ ...good, filters: [{ type: "text", field: "genre", match: "contains", value: "Gym" }] });
    invalid({ ...good, filters: [{ type: "text", field: "title", match: "regex", value: "Gym" }] });
    invalid({ ...good, sort: { by: "tempo", order: "desc" } });
    invalid({ ...good, sort: { by: "plays", order: "sideways" } });
  });

  it("refuses wrong types", () => {
    invalid({ ...good, limit: "50" });
    invalid({ ...good, filters: "plays > 1" });
    invalid({ ...good, filters: [{ type: "liked", in: "yes" }] });
    invalid({ ...good, filters: [{ type: "plays", min: 1.5 }] });
    invalid("SELECT * FROM plays");
    invalid(null);
    invalid([good]);
  });

  it("refuses out-of-range numbers: the limit, negative counts and lengths", () => {
    expect(invalid({ ...good, limit: MAX_LIMIT + 1 })).toMatch(/500/);
    invalid({ ...good, limit: 0 });
    invalid({ ...good, limit: 1e12 });
    invalid({ ...good, filters: [{ type: "plays", min: -1 }] });
    invalid({ ...good, filters: [{ type: "duration", min_seconds: -5 }] });
    invalid({ ...good, filters: [{ type: "duration", min_seconds: 600, max_seconds: 60 }] });
    invalid({ ...good, filters: [{ type: "duration" }] });
  });

  it("refuses impossible dates and a window that ends before it starts", () => {
    invalid({ ...good, filters: [{ type: "plays", min: 1, from: "2026-02-30" }] });
    invalid({ ...good, filters: [{ type: "plays", min: 1, from: "Oct 1" }] });
    invalid({ ...good, filters: [{ type: "last_played", from: "2026-11-01", to: "2026-10-01" }] });
  });

  it("refuses more than 8 filters and more than 4 named playlists", () => {
    const many = Array.from({ length: 9 }, () => ({ type: "liked", in: true }));
    invalid({ ...good, filters: many });
    // Names of 3+ characters, so the cap refuses them, not the name floor (lane 70308).
    const t = "aaa bbb ccc ddd eee in any of them";
    const five = ["aaa", "bbb", "ccc", "ddd", "eee"].map((n) => ({ type: "playlist", name: n, in: true }));
    expect(invalid({ source: { kind: "liked" }, filters: five }, t)).toBe("A description can name at most 4 playlists.");
  });

  it("refuses a name the user did not type (the model cannot introduce a name)", () => {
    // The name the model wrote is refused without being quoted (finding 70291-2).
    expect(
      invalid({ source: { kind: "playlist", name: "Rem's Secret Mix" } }, "songs from my gym playlist"),
    ).toBe("The rule's playlist name isn't in what you typed, so Lazy Boy won't look for it.");
    invalid({ ...good, filters: [{ type: "text", field: "artist", match: "contains", value: "Somebody Else" }] });
    invalid({ ...good, filters: [{ type: "plays", min: 1, context: "Workout" }] });
  });

  // Finding 70291-4: the playlist filter's name, not only the source's, is held to the user's words.
  const otherMix = { ...good, filters: [{ type: "playlist", name: "Somebody Else's Mix", in: false }] };

  it("refuses a playlist filter naming a playlist the user did not type", () => {
    expect(invalid(otherMix)).toBe("The rule's playlist name isn't in what you typed, so Lazy Boy won't look for it.");
  });

  it("accepts the same playlist filter once the user typed that name (control)", () => {
    const typed = `${TEXT}, not in Somebody Else's Mix`;
    expect(validateRule(otherMix, typed)).toEqual({ kind: "rule", rule: otherMix });
  });

  it("matches the user's words case-, space- and Han-script-insensitively", () => {
    expect(validateRule({ source: { kind: "playlist", name: "GYM" } }, "songs in my  gym playlist").kind).toBe("rule");
    // Typed in traditional, the model copied it in simplified: the same words to the app.
    // 3 characters: a name under 3 is refused (lane 70308, finding 70291-3).
    expect(validateRule({ source: { kind: "playlist", name: "周杰伦" } }, "songs in 周杰倫").kind).toBe("rule");
  });

  it("refuses an empty or over-long name", () => {
    invalid({ source: { kind: "playlist", name: "" } }, "x");
    invalid({ source: { kind: "playlist", name: "g".repeat(201) } }, "g".repeat(300));
  });
});

describe("70290 restateRule: the plain words come from code", () => {
  it("restates a rule line by line, with the resolved playlist names", () => {
    const rule = (validateRule(good, TEXT) as { rule: DescribeRule }).rule;
    expect(restateRule(rule, { playlists: { Gym: "Gym Rotation" } })).toEqual([
      "From your listening history",
      "Played at least 1 time from Oct 1, 2026 to Oct 31, 2026",
      "Not in “Gym Rotation”",
      "Artist contains “kalinda vos”",
      "Most played first",
      "Up to 50 songs",
    ]);
  });

  it("restates the other sources and filters", () => {
    const rule: DescribeRule = {
      source: { kind: "liked" },
      filters: [
        { type: "duration", min_seconds: 360 },
        { type: "plays", max: 0, from: "2026-01-01" },
        { type: "liked", in: true },
        { type: "last_played", to: "2026-06-30" },
        { type: "first_played", from: "2026-03-01", to: "2026-03-31" },
        { type: "text", field: "title", match: "excludes", value: "remix" },
      ],
      sort: { by: "duration", order: "desc" },
      limit: 100,
    };
    expect(restateRule(rule)).toEqual([
      "From your Liked Songs",
      "At least 6:00 long",
      "Not played since Jan 1, 2026",
      "In Liked Songs",
      "Last played on or before Jun 30, 2026",
      "First played from Mar 1, 2026 to Mar 31, 2026",
      "Title doesn't contain “remix”",
      "Longest first",
      "Up to 100 songs",
    ]);
  });
});

describe("70290 defaultPlaylistName", () => {
  it("is a short title made by code from the user's text", () => {
    expect(defaultPlaylistName("  liked songs over 6 minutes I haven't played this year ")).toBe(
      "Liked songs over 6 minutes I haven't played this year",
    );
    const long = defaultPlaylistName("songs ".repeat(40));
    expect(long.length).toBeLessThanOrEqual(60);
    expect(long.endsWith(" ")).toBe(false);
    expect(defaultPlaylistName("")).toBe("Described playlist");
  });
});

describe("70290 RULE_TOOL: the schema the model sees is closed", () => {
  it("forbids extra properties at every object level", () => {
    const open: string[] = [];
    const walk = (s: unknown, at: string) => {
      if (!s || typeof s !== "object") return;
      const o = s as Record<string, unknown>;
      if (o.type === "object" && o.additionalProperties !== false) open.push(at);
      for (const [k, v] of Object.entries(o)) walk(v, `${at}.${k}`);
    };
    walk(RULE_TOOL.input_schema, "input_schema");
    expect(open).toEqual([]);
  });
});
