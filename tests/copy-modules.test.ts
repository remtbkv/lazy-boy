// The wording modules (src/lib/copy/) and the editor's rewrite of them (lane 72762).
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copyOf, fill } from "@/lib/copy/core";
import { AREAS } from "@/lib/copy/index";
import { setMarks } from "@/lib/copy/marker";
import { parseEntries, parseGreetings, refusal, rewriteEntry, rewriteGreeting, tidy } from "@/lib/copy/rewrite";

const DIR = path.join(__dirname, "../src/lib/copy");
const source = (file: string) => readFileSync(path.join(DIR, `${file}.ts`), "utf8");
const GREETINGS = readFileSync(path.join(__dirname, "../src/content/greetings.md"), "utf8");

describe("the copy modules", () => {
  it("every module in the folder is in the registry", () => {
    const helpers = ["core", "marker", "rich", "rewrite", "index"];
    const files = readdirSync(DIR).map((f) => f.replace(/\.tsx?$/, "")).filter((f) => !helpers.includes(f));
    expect(AREAS.map((a) => a.file).sort()).toEqual(files.sort());
  });

  it.each(AREAS.map((a) => [a.file, a] as const))("%s: the file's one-per-line entries are the module's entries, so the editor reaches each", (file, a) => {
    expect(Object.keys(a.say.entries).length).toBeGreaterThan(0);
    expect(parseEntries(source(file))).toEqual(a.say.entries);
  });

  it("no label is used twice", () => {
    const labels = AREAS.flatMap((a) => Object.keys(a.say.entries));
    expect(labels.filter((l, i) => labels.indexOf(l) !== i)).toEqual([]);
  });

  it("every entry could be saved as it stands", () => {
    for (const a of AREAS) for (const [l, t] of Object.entries(a.say.entries)) expect([l, refusal(t, t)]).toEqual([l, null]);
  });
});

describe("copyOf", () => {
  afterEach(() => setMarks(null));
  const say = copyOf({ X1: "plain", X2: "{n} of {total}", X3: "“{name}” saved" });

  it("fills each placeholder once, and never one inside a value", () => {
    expect(say("X1")).toBe("plain");
    expect(say("X2", { n: 1, total: 0 })).toBe("1 of 0");
    expect(say("X3", { name: "{name} $& {n}" })).toBe("“{name} $& {n}” saved");
    expect(fill("{a} {b}", { a: "x" })).toBe("x {b}");
  });

  it("carries a label only while the editor's marks are set", () => {
    setMarks((l) => [`<${l}>`, "</>"]);
    expect(say("X1")).toBe("<X1>plain</>");
    setMarks(null);
    expect(say("X1")).toBe("plain");
  });
});

describe("the placeholder guard", () => {
  it("lets the words around a placeholder change, and its place", () => {
    expect(refusal("Saved {count} songs to “{name}”", "{name} now has {count} more")).toBeNull();
    expect(refusal("Clear", "Start over")).toBeNull();
  });
  it("refuses a dropped, misspelled, added or half-typed placeholder, and an empty line, saying which", () => {
    expect(refusal("{n} songs", "songs")).toContain("{n} is missing");
    expect(refusal("Saved to “{name}”", "Saved to “{nmae}”")).toContain("{name} is missing");
    expect(refusal("Saved to “{name}”", "Saved to “{Name}”")).toContain("{name} is missing");
    expect(refusal("{n} songs", "{n} songs in {name}")).toContain("{name} is not something the app fills in here");
    expect(refusal("Clear", "Clear {n}")).toContain("This text has none");
    expect(refusal("{n} songs", "{n} songs {")).toContain("on its own");
    expect(refusal("Clear", "   ")).toContain("empty");
  });
});

describe("the file rewrite", () => {
  const hard = `a "quoted" \\ back\\slash, “curly”, $& $1 {n} ünïcode 🎵`;

  it.each(AREAS.map((a) => [a.file, a] as const))("%s: an edit and its undo keep every other byte", (file, a) => {
    const src = source(file);
    for (const [label, was] of Object.entries(a.say.entries)) {
      const edited = rewriteEntry(src, label, hard);
      expect(parseEntries(edited)).toEqual({ ...a.say.entries, [label]: hard });
      // The one changed line apart, the file is the same file.
      const [x, y] = [src.split("\n"), edited.split("\n")];
      expect(y.length).toBe(x.length);
      expect(x.filter((l, i) => l !== y[i])).toEqual([expect.stringContaining(`${label}: `)]);
      expect(rewriteEntry(edited, label, was)).toBe(src);
    }
  });

  it("a label that is not there, or only a longer one's start, is refused", () => {
    expect(() => rewriteEntry(source("home"), "HM999", "x")).toThrow("HM999");
    expect(() => rewriteEntry(source("home"), "HM", "x")).toThrow("HM");
  });

  it("what is typed is stored as one line, with the entry's own end spaces", () => {
    expect(tidy("a", "  two\n  lines ")).toBe("two lines");
    expect(tidy(" a ", "b")).toBe(" b ");
  });

  it("greetings.md: the page's greetings, and an edit that keeps every other byte", () => {
    const all = parseGreetings(GREETINGS);
    expect(all.GR1).toBe("Back for more?");
    // The rule Home reads the file by (home/page.tsx loadGreetings).
    const page = GREETINGS.split("\n").map((l) => l.trim()).filter((l) => /^[-*]\s+/.test(l)).map((l) => l.replace(/^[-*]\s+/, "").trim());
    expect(Object.values(all)).toEqual(page);
    for (const [l, was] of Object.entries(all)) {
      const edited = rewriteGreeting(GREETINGS, l, hard);
      expect(parseGreetings(edited)).toEqual({ ...all, [l]: hard });
      expect(rewriteGreeting(edited, l, was)).toBe(GREETINGS);
    }
    expect(() => rewriteGreeting(GREETINGS, "GR999", "x")).toThrow("GR999");
  });

  it("a pasted U+2028 or U+2029 stays in the line, in greetings.md and in a module", () => {
    const typed = "Back\u2028again\u2029- and again";
    const md = rewriteGreeting(GREETINGS, "GR1", typed);
    expect(parseGreetings(md)).toEqual({ ...parseGreetings(GREETINGS), GR1: typed });
    expect(rewriteGreeting(md, "GR1", parseGreetings(GREETINGS).GR1)).toBe(GREETINGS);
    expect(parseEntries(rewriteEntry(source("home"), "HM1", typed)).HM1).toBe(typed);
  });
});
