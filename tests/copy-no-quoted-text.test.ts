// No test quotes the app's text (lane 72778). Rem rewords the lines of src/lib/copy on /dev/wording,
// so a test that spells one out fails on an ordinary edit: it names the line by its label instead,
// copy("HM17") (copy-text.ts). This reads every test file and fails on a string, template or pattern
// that holds a line.
//
// What counts as holding one, so that test data does not:
//   a line of three words or more: anywhere in the string, its {name}s standing for any value;
//   one of two words ("Save queue", "Play from {name}") or of one word and a count ("{n} songs"):
//   when it is the whole string, or all that an element, an attribute or a toast's "ok: " holds;
//   one word ("Merge"): the same, but as a whole string only where a test asserts it or looks a control
//   up by it, and DATA words, the ones tests name songs and lists by, never as a whole string. So a line
//   changed to a word some test uses as data does not fail here.
// Seven words in a row out of a longer line count as well, the way a test quotes part of a paragraph, and
// any two when a test asserts them and nothing else: toMatch(/No active device/).
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { AREAS } from "@/lib/copy";
import { parseGreetings } from "@/lib/copy/rewrite";

const ROOT = path.resolve(__dirname, "..");

const DATA = new Set(["Album", "Artist", "B", "Name", "Playlist", "Song", "Songs", "Title", "artists", "duplicate", "playlist", "playlists", "plays", "songs"]);
// Two words of a line that tests also want from elsewhere: a script's usage line, Spotify's 404, the capture
// state's reason, a name.
const PHRASES = new Set(["is required", "not found", "signed out", "Rem Turatbekov"]);

// Strings that are a line's words and not a quote of it: "file: string" and why.
const FRIENDS = "the Friends page's own text, which has no copy module yet (ui/72740-friends adds it)";
const HTTP = "the message of a 404 the stand-in Spotify answers";
const ALLOWED: Record<string, string> = {
  "tests/isolation/friends-queue.test.ts: Sent to Bee.": FRIENDS,
  "tests/isolation/friends-cross.test.ts: sees the songs in every playlist you own that is public on Spotify": FRIENDS,
  "tests/isolation/friends-cross.test.ts: never see your Liked Songs, your private playlists, playlists you only follow or collaborate on": FRIENDS,
  "tests/lane72721-q20-rowless-playlist-header.test.ts: Not found": HTTP,
  "tests/rehearsal/standin.mjs: Not found": HTTP,
};
// Files whose strings are samples for the scan they test, not the app's text.
const SAMPLES = ["tests/copy-no-quoted-text.test.ts", "tests/copy-no-stray-text.test.ts"];

const LINES: [label: string, text: string][] = [
  ...AREAS.flatMap((a) => Object.entries(a.say.entries)),
  ...Object.entries(parseGreetings(readFileSync(path.join(ROOT, "src/content/greetings.md"), "utf8"))),
];

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return n === "node_modules" ? [] : statSync(p).isDirectory() ? walk(p) : [p];
  });

const words = (s: string) => s.match(/[\p{L}\p{N}'-]+/gu) ?? [];
const pattern = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const straight = (s: string) =>
  s.replace(/&(apos|#x27|#39);|’/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const COUNT = /^(n|h|m|count|added|removed|kept|only|shared|shown|total)$/;
const HOLE = "\u0001"; // a template's ${...}
const RUN = 7;
const PIECES = new RegExp(`${HOLE}|<[^>]*>|\\.[*+]\\??|\\|`); // what sits between two pieces of text in a template, a page or a pattern
// expect(...).toBe(...), press("Merge"), s.click("Play"), groupBtn("Base"), getByText("Retry"), html.includes("Pause").
const USES = /\.to[A-Z]\w*$|(^|\.)(includes|indexOf|startsWith|endsWith)$|(press|click|tap|btn|button|item|menu|label|text|find|open|By[A-Z]\w*)$/i;

/** What finds the lines of `lines` in a string: their labels. */
function finder(lines: [label: string, text: string][]) {
  const runs = new Map<string, string>();
  const pats = lines.map(([label, raw]) => {
    const text = straight(raw).trim();
    const parts = text.split(/\{(\w+)\}/);
    for (let i = 0; i < parts.length; i += 2) {
      const w = words(parts[i]);
      for (let k = 0; k + RUN <= w.length; k++) runs.set(w.slice(k, k + RUN).join(" "), label);
    }
    const body = parts.map((p, i) => (i % 2 ? (COUNT.test(p) ? `(?:[\\d,]+|${HOLE})` : "[^<>]{1,90}?") : pattern(p))).join("");
    const bare = parts.filter((_, i) => i % 2 === 0).join(" ");
    const size = words(bare).filter((w) => /\p{L}{2}|^[aAI]$/u.test(w)).length;
    // "In {playlists}": one word and a value of any kind is too little to know a line by.
    if (size === 0 || (size === 1 && parts.some((p, i) => i % 2 && !COUNT.test(p)))) return { label, must: "", re: null, word: null };
    const inside = `(?:> ?|="|='|^(?:ok|err|loading|success): )${body}(?:$| ?[<"]|'(?!\\p{L}))`;
    const shape = size >= 3 ? `(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])` : size === 1 && parts.length === 1 ? inside : `^${body}$|${inside}`;
    const must = parts.filter((_, i) => i % 2 === 0).reduce((a, b) => (b.length > a.length ? b : a)); // looked for first: cheaper than the pattern
    return { label, must, re: new RegExp(shape, "u"), word: size === 1 && !DATA.has(text) ? text : null };
  });
  // The words between a line's values, two at least: "only in" of "{only} only in “{name}”".
  const between = lines.flatMap(([label, raw]) =>
    /\{\w+\}/.test(raw)
      ? straight(raw).split(/\{\w+\}/).map((t) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")).filter((t) => !PHRASES.has(t) && words(t).filter((w) => /\p{L}{2}/u.test(w)).length >= 2)
          .map((text) => ({ label, text, re: new RegExp(`(?<![\\p{L}\\p{N}])${pattern(text)}(?![\\p{L}\\p{N}])`, "u") }))
      : [],
  );
  const whole = lines.map(([label, raw]) => ({ label, text: straight(raw), lower: straight(raw).toLowerCase() }));
  /** The line a wanted piece of text is part of, by its first and last word whole. */
  const partOf = (piece: string, flags: string): string[] => {
    const p = piece.trim();
    if (PHRASES.has(p) || words(p).filter((w) => /\p{L}{2}/u.test(w)).length < 2) return [];
    const near = whole.filter((l) => l.lower.includes(p.toLowerCase()));
    if (!near.length) return [];
    const part = new RegExp(`(?<![\\p{L}\\p{N}])${pattern(p)}(?![\\p{L}\\p{N}])`, `u${flags}`);
    return near.filter((l) => part.test(l.text)).map((l) => l.label);
  };
  const look = (raw: string, asserted: boolean, wanted: string | null): string[] => {
    const s = straight(raw);
    if (!/\p{L}/u.test(s)) return [];
    const hits = pats.filter((p) => p.re && s.includes(p.must) && (p.re.test(s) || (asserted && p.word !== null && s.split(" · ").includes(p.word)))).map((p) => p.label);
    if (hits.length) return hits;
    const w = words(s);
    for (let k = 0; k + RUN <= w.length; k++) {
      const label = runs.get(w.slice(k, k + RUN).join(" "));
      if (label) return [label];
    }
    if (wanted === null) return [];
    const parts = between.filter((b) => s.includes(b.text) && b.re.test(s)).map((b) => b.label);
    return [...new Set([...parts, ...s.split(PIECES).flatMap((p) => partOf(p, wanted))])];
  };
  const seen = new Map<string, string[]>(); // the suite repeats most of its strings
  return (raw: string, asserted: boolean, wanted: string | null = null): string[] => {
    const key = `${asserted}${wanted}:${raw}`;
    const known = seen.get(key) ?? look(raw, asserted, wanted);
    seen.set(key, known);
    return known;
  };
}

/** The strings of a test file that hold a line, as { line, text, labels }. A test's own title and an
 *  expect's message say what is checked and check nothing, so they may use the words. */
function quotes(rel: string, src: string, find: ReturnType<typeof finder>) {
  const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, true);
  const out: { line: number; text: string; labels: string[] }[] = [];
  const isTitle = (n: ts.Node): boolean => {
    const call = n.parent;
    if (!ts.isCallExpression(call)) return false;
    const f = call.expression.getText(sf);
    return (call.arguments[0] === n && /^(describe|it|test)\b/.test(f)) || (call.arguments[1] === n && f === "expect") || /^console\.\w+$/.test(f);
  };
  /** Is this string in the arguments of an expect or of what finds or presses a control? */
  const isAsserted = (n: ts.Node): boolean => {
    for (let p = n.parent; p && !ts.isStatement(p) && !ts.isFunctionLike(p); p = p.parent) {
      if (ts.isCallExpression(p) && USES.test(p.expression.getText(sf))) return true;
    }
    return false;
  };
  /** For what an expect wants to see, not what it wants gone: the case flag to look for it with. */
  const isWanted = (n: ts.Node): string | null => {
    const call = n.parent;
    const f = ts.isCallExpression(call) ? call.expression.getText(sf) : "";
    if (!/\.to(Be|Equal|Contain|Match|StrictEqual)$/.test(f) || /\.not\.\w+$/.test(f)) return null;
    return ts.isRegularExpressionLiteral(n) && /\/[a-z]*i[a-z]*$/.test(n.text) ? "i" : "";
  };
  const visit = (n: ts.Node) => {
    let s: string | null = null;
    if (ts.isStringLiteralLike(n) || ts.isJsxText(n)) s = n.text;
    else if (ts.isTemplateExpression(n)) s = [n.head.text, ...n.templateSpans.map((x) => x.literal.text)].join(HOLE);
    else if (ts.isRegularExpressionLiteral(n)) s = n.text.replace(/^\/\^?|\$?\/\w*$/g, "").replace(/\\([^\w])/g, "$1");
    if (s !== null && !ts.isImportDeclaration(n.parent) && !isTitle(n)) {
      const labels = find(s, isAsserted(n), isWanted(n));
      if (labels.length) out.push({ line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, text: s, labels });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

describe("no test quotes a line of src/lib/copy", () => {
  it("every test names a line by its label", () => {
    const files = [...walk(path.join(ROOT, "tests")), ...walk(path.join(ROOT, "src")).filter((f) => /\.test\./.test(f)), ...walk(path.join(ROOT, "scripts")).filter((f) => path.basename(f).startsWith("test-"))]
      .filter((f) => /\.(ts|tsx|mts|mjs|js)$/.test(f))
      .map((f) => path.relative(ROOT, f))
      .filter((rel) => !SAMPLES.includes(rel));
    expect(files.length).toBeGreaterThan(900);
    const find = finder(LINES);
    const used = new Set<string>();
    const found = files.flatMap((rel) =>
      quotes(rel, readFileSync(path.join(ROOT, rel), "utf8"), find)
        .filter((q) => {
          const key = `${rel}: ${q.text}`;
          if (Object.hasOwn(ALLOWED, key)) used.add(key);
          return !Object.hasOwn(ALLOWED, key);
        })
        .map((q) => `${rel}:${q.line} ${q.labels.join(" or ")}: ${q.text.replaceAll(HOLE, "${}").slice(0, 120)}`),
    );
    expect(found, 'name the line by its label, copy("HM17") from tests/copy-text.ts; a string that is test data goes on ALLOWED with the reason').toEqual([]);
    // An exemption for a string that is gone, or whose line now reads otherwise, is only noise: reported, never failed.
    const idle = Object.keys(ALLOWED).filter((k) => !used.has(k));
    if (idle.length) console.log(`copy-no-quoted-text: exemptions nothing uses now: ${idle.join("; ")}`);
  }, 60_000); // about 1,100 files to parse

  // The scan itself, on lines of its own.
  const find = finder([
    ["X1", "No playlists yet."],
    ["X2", "Save queue"],
    ["X3", "Saved {count} songs to “{name}”"],
    ["X4", "Couldn't reach the server — try again"],
    ["X5", "Song"],
    ["X6", "Play from {name}"],
    ["X7", "Rem sees your name and email on a page of the app only he can open; nobody else does."],
    ["X8", "{n} songs"],
    ["X9", "Merge"],
    ["X10", "In {playlists}"],
    ["X11", "You"],
  ]);
  const labels = (src: string) => quotes("t.test.ts", src, find).flatMap((q) => q.labels);
  it.each([
    ["a whole line", `expect(t).toContain("No playlists yet.");`, "X1"],
    ["a line inside a longer string", "expect(t).toBe(`err: Couldn't reach the server — try again`);", "X4"],
    ["a line as HTML writes it", `expect(h).toContain("<p>Couldn&#x27;t reach the server — try again</p>");`, "X4"],
    ["a line in a pattern", `expect(t).toMatch(/^No playlists yet\\.$/);`, "X1"],
    ["a line with its values", `expect(t).toBe("ok: Saved 1,234 songs to “Mix”");`, "X3"],
    ["a line with a template's values", "expect(t).toBe(`Saved ${n} songs to “${name}”`);", "X3"],
    ["a line kept in a constant", `const EMPTY = "No playlists yet.";`, "X1"],
    ["a short line on its own", `press("Save queue");`, "X2"],
    ["a short line in an element", `expect(h).toContain(">Save queue</button>");`, "X2"],
    ["a short line with its value", `press("Play from Mix");`, "X6"],
    ["a count", `expect(t).toBe("12 songs");`, "X8"],
    ["one word asserted", `expect(t).toBe("Merge");`, "X9"],
    ["one word that finds a control", `await press("Merge");`, "X9"],
    ["a data word in an element", `expect(h).toMatch(/>Song<\\/th>/);`, "X5"],
    ["a few words of a line in a pattern", `expect(t).toMatch(/reach the server/i);`, "X4"],
    ["a few words of a line with a value", "expect(t).toContain(`songs to “${name}`);", "X3"],
    ["the start of a line and its value", `expect(t).toContain("songs to “Mix");`, "X3"],
    ["one word and a count after it", `expect(t).toBe("Merge · 2");`, "X9"],
    ["part of a paragraph", `expect(t).toContain("sees your name and email on a page");`, "X7"],
  ])("catches %s", (_what, src, label) => expect(labels(src)).toEqual([label]));
  it.each([
    ["a label", `expect(t).toContain(copy("X1"));`],
    ["a test's title", `it("Save queue", () => {}); describe("No playlists yet.", () => {});`],
    ["an expect's message", `expect(x, "No playlists yet.").toBe(1);`],
    ["a comment", `// No playlists yet.\nconst a = 1;`],
    ["a data word as data", `const t = { name: "Song", artist: "A" };`],
    ["a short line inside other words", `const s = "Save queue is slow";`],
    ["one word as data", `const t = { name: "Merge" };`],
    ["a word before an apostrophe", `expect(t).toBe("You've sent it.");`],
    ["one word and any value", `expect(t).toBe("In both");`],
    ["a few words of a line that must be gone", `expect(t).not.toContain("playlists yet");`],
    ["a few words as data", `const t = { name: "the server" };`],
    ["other text", `expect(t).toContain("No playlists here");`],
  ])("leaves %s", (_what, src) => expect(labels(src)).toEqual([]));
});
