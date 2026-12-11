// "Describe a playlist" (docs/FEATURES.md, lane 70290): the closed rule a description turns into.
//
// The model fills one forced tool call shaped by RULE_TOOL below; what comes back is a CANDIDATE,
// and validateRule() is the only way it becomes a DescribeRule. The validator re-checks everything
// the schema says and more: unknown keys at any level, unknown kinds, types, fields, operators and
// sort keys, wrong types, out-of-range numbers, impossible dates, and any name (a playlist, an
// artist, a "From" context) that is not in the user's own words. So a model answer can only ask
// for reads the executor (describe-run.ts) already knows, over names the user typed; the executor
// matches those names by code.
//
// Pure: no store, no network. The restatement the user sees is written here, from the rule, by
// code, never by the model.
import { formatDuration } from "@/lib/format";
import { hanFold } from "@/lib/han-fold";

/** Model calls a user may make per UTC day (the route's cap, meta.ai_describe_calls). */
export const DESCRIBE_DAILY_CAP = 20;
/** The longest description the route accepts. */
export const MAX_TEXT_CHARS = 300;
/** Songs one described playlist may hold: 5 batched adds at Spotify's 100 a call. */
export const MAX_LIMIT = 500;
export const DEFAULT_LIMIT = 100;
export const MAX_FILTERS = 8;
/** Playlists one rule may name (source and filters together): each is one indexed read. */
export const MAX_NAMED_PLAYLISTS = 4;
const MAX_NAME = 200;
/** The shortest name a rule may hold, in characters of its match form (finding 70291-3). */
const MIN_NAME = 3;
const MAX_ASKED_FOR = 60;

export type Day = string; // YYYY-MM-DD in the user's zone; `to` is inclusive

export type Source =
  | { kind: "liked" }
  | { kind: "library" }
  | { kind: "history" }
  | { kind: "playlist"; name: string };

export type Filter =
  | { type: "text"; field: "title" | "artist" | "album"; match: "contains" | "excludes"; value: string }
  | { type: "duration"; min_seconds?: number; max_seconds?: number }
  | { type: "plays"; min?: number; max?: number; from?: Day; to?: Day; context?: string }
  | { type: "first_played"; from?: Day; to?: Day }
  | { type: "last_played"; from?: Day; to?: Day }
  | { type: "playlist"; name: string; in: boolean }
  | { type: "liked"; in: boolean };

export type SortKey = "plays" | "last_played" | "first_played" | "duration" | "title" | "artist";

export type DescribeRule = {
  source: Source;
  filters: Filter[];
  sort?: { by: SortKey; order: "asc" | "desc" };
  limit: number;
};

export type Validated =
  | { kind: "rule"; rule: DescribeRule }
  | { kind: "unsupported"; askedFor: string | null }
  | { kind: "invalid"; error: string };

const SOURCE_KINDS = ["liked", "library", "history", "playlist"] as const;
const TEXT_FIELDS = ["title", "artist", "album"] as const;
const MATCHES = ["contains", "excludes"] as const;
const SORT_KEYS = ["plays", "last_played", "first_played", "duration", "title", "artist"] as const;
const ORDERS = ["asc", "desc"] as const;

// ── The tool the model must call ────────────────────────────────────────────────────────
const day = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "YYYY-MM-DD in the user's time zone" };
const closed = (properties: Record<string, unknown>, required: string[]) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const count = { type: "integer", minimum: 0 };

export const RULE_TOOL = {
  name: "playlist_rule",
  description:
    "The playlist the user described, as a rule over their own library and listening history. " +
    "Set `unsupported` alone when the request needs something the fields cannot express.",
  input_schema: closed(
    {
      source: {
        anyOf: [
          closed({ kind: { type: "string", enum: ["liked", "library", "history"] } }, ["kind"]),
          closed({ kind: { type: "string", enum: ["playlist"] }, name: { type: "string" } }, ["kind", "name"]),
        ],
      },
      filters: {
        type: "array",
        maxItems: MAX_FILTERS,
        items: {
          anyOf: [
            closed(
              {
                type: { type: "string", enum: ["text"] },
                field: { type: "string", enum: [...TEXT_FIELDS] },
                match: { type: "string", enum: [...MATCHES] },
                value: { type: "string" },
              },
              ["type", "field", "match", "value"],
            ),
            closed(
              { type: { type: "string", enum: ["duration"] }, min_seconds: count, max_seconds: count },
              ["type"],
            ),
            closed(
              {
                type: { type: "string", enum: ["plays"] },
                min: count,
                max: count,
                from: day,
                to: day,
                context: { type: "string" },
              },
              ["type"],
            ),
            closed({ type: { type: "string", enum: ["first_played", "last_played"] }, from: day, to: day }, ["type"]),
            closed({ type: { type: "string", enum: ["playlist"] }, name: { type: "string" }, in: { type: "boolean" } }, [
              "type",
              "name",
              "in",
            ]),
            closed({ type: { type: "string", enum: ["liked"] }, in: { type: "boolean" } }, ["type", "in"]),
          ],
        },
      },
      sort: closed(
        { by: { type: "string", enum: [...SORT_KEYS] }, order: { type: "string", enum: [...ORDERS] } },
        ["by", "order"],
      ),
      limit: { type: "integer", minimum: 1, maximum: MAX_LIMIT },
      unsupported: closed({ asked_for: { type: "string" } }, ["asked_for"]),
    },
    [],
  ),
} as const;

// ── Validation ──────────────────────────────────────────────────────────────────────────

/** The match form of a name: Han-folded, lower-cased, whitespace collapsed. */
export function matchForm(s: string): string {
  return hanFold(s).replace(/\s+/g, " ").trim();
}

/** A refusal's `message` is written by code. `quoted` is the same refusal naming a value from the
 *  model's answer, shown only when that value is in the user's own text (validateRule's catch), so
 *  the page never shows text the model wrote (finding 70291-2). */
type Quoted = { value: string; message: string };
class Refusal extends Error {
  quoted?: Quoted;
  constructor(message: string, quoted?: Quoted) {
    super(message);
    this.quoted = quoted;
  }
}
const refuse = (msg: string, quoted?: Quoted): never => {
  throw new Refusal(msg, quoted);
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function obj(v: unknown, what: string, allowed: readonly string[]): Record<string, unknown> {
  if (!isPlainObject(v)) refuse(`The rule's ${what} wasn't in the right shape.`);
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!allowed.includes(k)) {
      const q = k.slice(0, 40);
      refuse("The rule had a field Lazy Boy doesn't know.", {
        value: q,
        message: `The rule had a field Lazy Boy doesn't know: “${q}”.`,
      });
    }
  }
  return o;
}

function oneOf<T extends string>(v: unknown, options: readonly T[], what: string): T {
  if (typeof v !== "string" || !(options as readonly string[]).includes(v)) {
    const q = String(v).slice(0, 40);
    refuse(`The rule asked for a ${what} Lazy Boy doesn't know.`, {
      value: q,
      message: `The rule asked for a ${what} Lazy Boy doesn't know: “${q}”.`,
    });
  }
  return v as T;
}

function bool(v: unknown, what: string): boolean {
  if (typeof v !== "boolean") refuse(`The rule's ${what} wasn't true or false.`);
  return v as boolean;
}

function whole(v: unknown, what: string, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    refuse(`The ${what} must be a whole number from ${min} to ${max}.`);
  }
  return v as number;
}

function optWhole(v: unknown, what: string, min: number, max: number): number | undefined {
  return v === undefined ? undefined : whole(v, what, min, max);
}

function dayOf(v: unknown): Day | undefined {
  if (v === undefined) return undefined;
  const m = typeof v === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(v) : null;
  if (!m) {
    const q = String(v).slice(0, 20);
    return refuse("The rule had a date Lazy Boy can't use.", { value: q, message: `“${q}” isn't a date Lazy Boy can use.` });
  }
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) {
    refuse("The rule had a date that doesn't exist.", { value: v as string, message: `“${v}” isn't a real date.` });
  }
  return v as Day;
}

function window(o: Record<string, unknown>): { from?: Day; to?: Day } {
  const from = dayOf(o.from);
  const to = dayOf(o.to);
  if (from && to && from > to) refuse("The rule's dates end before they start.");
  return { ...(from ? { from } : {}), ...(to ? { to } : {}) };
}

const WORD_START = /^[\p{L}\p{N}\p{M}]/u;
const WORD_END = /[\p{L}\p{N}\p{M}]$/u;

/** Whether `name` is a whole-word span of `text` (both already in match form): some occurrence
 *  neither starts nor ends inside a word of the text, so the model can copy a span the user typed
 *  but cannot carve one out of a word (finding 70291-3). */
function wholeWordsOf(text: string, name: string): boolean {
  for (let i = text.indexOf(name); i !== -1; i = text.indexOf(name, i + 1)) {
    const before = text.slice(0, i);
    const after = text.slice(i + name.length);
    const cutStart = WORD_END.test(before) && WORD_START.test(name);
    const cutEnd = WORD_START.test(after) && WORD_END.test(name);
    if (!cutStart && !cutEnd) return true;
  }
  return false;
}

/** A name from the rule, held to the user's own words: a whole-word span of the typed text, at
 *  least MIN_NAME characters. */
function usersWord(v: unknown, text: string, what: string): string {
  if (typeof v !== "string" || !v.trim()) return refuse(`The rule's ${what} was empty.`);
  if (v.length > MAX_NAME) refuse(`The rule's ${what} was too long.`);
  if (Array.from(matchForm(v)).length < MIN_NAME) refuse(`The rule's ${what} was too short for Lazy Boy to look for.`);
  if (!wholeWordsOf(matchForm(text), matchForm(v))) {
    // Never quoted: a value that reaches this line is by definition not a span of the user's words.
    refuse(`The rule's ${what} isn't in what you typed, so Lazy Boy won't look for it.`);
  }
  return v;
}

function minMax(min: number | undefined, max: number | undefined, what: string): void {
  if (min === undefined && max === undefined) refuse(`The rule's ${what} filter had no bounds.`);
  if (min !== undefined && max !== undefined && min > max) refuse(`The rule's ${what} filter had its bounds swapped.`);
}

function filterOf(v: unknown, text: string): Filter {
  if (!isPlainObject(v)) return refuse("A filter in the rule wasn't in the right shape.");
  const type = oneOf(v.type, ["text", "duration", "plays", "first_played", "last_played", "playlist", "liked"] as const, "filter");
  switch (type) {
    case "text": {
      const o = obj(v, "text filter", ["type", "field", "match", "value"]);
      return {
        type,
        field: oneOf(o.field, TEXT_FIELDS, "field"),
        match: oneOf(o.match, MATCHES, "match"),
        value: usersWord(o.value, text, "text"),
      };
    }
    case "duration": {
      const o = obj(v, "length filter", ["type", "min_seconds", "max_seconds"]);
      const min = optWhole(o.min_seconds, "shortest length in seconds", 0, 86_400);
      const max = optWhole(o.max_seconds, "longest length in seconds", 0, 86_400);
      minMax(min, max, "length");
      return { type, ...(min !== undefined ? { min_seconds: min } : {}), ...(max !== undefined ? { max_seconds: max } : {}) };
    }
    case "plays": {
      const o = obj(v, "plays filter", ["type", "min", "max", "from", "to", "context"]);
      const min = optWhole(o.min, "fewest plays", 0, 1_000_000);
      const max = optWhole(o.max, "most plays", 0, 1_000_000);
      minMax(min, max, "plays");
      const context = o.context === undefined ? undefined : usersWord(o.context, text, "“played from”");
      return {
        type,
        ...(min !== undefined ? { min } : {}),
        ...(max !== undefined ? { max } : {}),
        ...window(o),
        ...(context !== undefined ? { context } : {}),
      };
    }
    case "first_played":
    case "last_played": {
      const o = obj(v, "date filter", ["type", "from", "to"]);
      const w = window(o);
      if (!w.from && !w.to) refuse("The rule's date filter had no dates.");
      return { type, ...w };
    }
    case "playlist": {
      const o = obj(v, "playlist filter", ["type", "name", "in"]);
      return { type, name: usersWord(o.name, text, "playlist name"), in: bool(o.in, "playlist filter") };
    }
    case "liked": {
      const o = obj(v, "Liked Songs filter", ["type", "in"]);
      return { type, in: bool(o.in, "Liked Songs filter") };
    }
  }
}

function sourceOf(v: unknown, text: string): Source {
  if (!isPlainObject(v)) return refuse("The rule had no source.");
  const kind = oneOf(v.kind, SOURCE_KINDS, "source");
  if (kind === "playlist") {
    const o = obj(v, "source", ["kind", "name"]);
    return { kind, name: usersWord(o.name, text, "playlist name") };
  }
  obj(v, "source", ["kind"]);
  return { kind };
}

/** The model's tool input → a rule, an "unsupported" answer, or a plain refusal. `text` is what
 *  the user typed: every name in the rule must be in it. */
export function validateRule(input: unknown, text: string): Validated {
  try {
    if (!isPlainObject(input)) return refuse("The answer wasn't a rule.");
    if ("unsupported" in input) {
      obj(input, "answer", ["unsupported"]);
      const u = obj(input.unsupported, "answer", ["asked_for"]);
      if (typeof u.asked_for !== "string" || !u.asked_for.trim()) refuse("The answer didn't say what it couldn't do.");
      // Quoted back to the user only when it is their own word, so the page never shows text the
      // model wrote (self-attack 1, lane 70290).
      const asked = String(u.asked_for).trim().slice(0, MAX_ASKED_FOR);
      return { kind: "unsupported", askedFor: matchForm(text).includes(matchForm(asked)) ? asked : null };
    }
    const o = obj(input, "answer", ["source", "filters", "sort", "limit"]);
    const source = sourceOf(o.source, text);
    if (o.filters !== undefined && !Array.isArray(o.filters)) refuse("The rule's filters weren't a list.");
    const raw = (o.filters ?? []) as unknown[];
    if (raw.length > MAX_FILTERS) refuse(`The rule had more than ${MAX_FILTERS} filters.`);
    const filters = raw.map((f) => filterOf(f, text));
    const named = (source.kind === "playlist" ? 1 : 0) + filters.filter((f) => f.type === "playlist").length;
    if (named > MAX_NAMED_PLAYLISTS) refuse(`A description can name at most ${MAX_NAMED_PLAYLISTS} playlists.`);
    let sort: DescribeRule["sort"];
    if (o.sort !== undefined) {
      const s = obj(o.sort, "sort", ["by", "order"]);
      sort = { by: oneOf(s.by, SORT_KEYS, "sort"), order: oneOf(s.order, ORDERS, "sort order") };
    }
    const limit = o.limit === undefined ? DEFAULT_LIMIT : whole(o.limit, "limit", 1, MAX_LIMIT);
    return { kind: "rule", rule: { source, filters, ...(sort ? { sort } : {}), limit } };
  } catch (e) {
    if (e instanceof Refusal) {
      const q = e.quoted;
      return { kind: "invalid", error: q && matchForm(text).includes(matchForm(q.value)) ? q.message : e.message };
    }
    throw e;
  }
}

// ── The plain words, written by code ───────────────────────────────────────────────────
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-10-01" → "Oct 1, 2026". */
export function dayWords(d: Day): string {
  const [y, m, dd] = d.split("-").map(Number);
  return `${MONTHS[m - 1]} ${dd}, ${y}`;
}

function windowWords(w: { from?: Day; to?: Day }, since: string): string {
  if (w.from && w.to) return ` from ${dayWords(w.from)} to ${dayWords(w.to)}`;
  if (w.from) return ` ${since} ${dayWords(w.from)}`;
  if (w.to) return ` on or before ${dayWords(w.to)}`;
  return "";
}

const times = (n: number) => `${n} time${n === 1 ? "" : "s"}`;
const FIELD_WORD = { title: "Title", artist: "Artist", album: "Album" } as const;
const SORT_WORDS: Record<SortKey, Record<"asc" | "desc", string>> = {
  plays: { desc: "Most played first", asc: "Least played first" },
  last_played: { desc: "Most recently played first", asc: "Least recently played first" },
  first_played: { desc: "Newest discoveries first", asc: "Oldest discoveries first" },
  duration: { desc: "Longest first", asc: "Shortest first" },
  title: { asc: "By title, A to Z", desc: "By title, Z to A" },
  artist: { asc: "By artist, A to Z", desc: "By artist, Z to A" },
};

function filterWords(f: Filter, pl: (words: string) => string): string {
  switch (f.type) {
    case "text":
      return `${FIELD_WORD[f.field]} ${f.match === "contains" ? "contains" : "doesn't contain"} “${f.value}”`;
    case "duration": {
      const len = (s: number) => formatDuration(s * 1000).replace("—", "0:00");
      if (f.min_seconds !== undefined && f.max_seconds !== undefined) {
        return `Between ${len(f.min_seconds)} and ${len(f.max_seconds)} long`;
      }
      return f.min_seconds !== undefined ? `At least ${len(f.min_seconds)} long` : `At most ${len(f.max_seconds!)} long`;
    }
    case "plays": {
      const { min, max } = f;
      let head: string;
      if (max === 0) head = "Not played";
      else if (min !== undefined && max !== undefined) head = min === max ? `Played exactly ${times(min)}` : `Played ${min} to ${max} times`;
      else if (min !== undefined) head = `Played at least ${times(min)}`;
      else head = `Played at most ${times(max!)}`;
      const ctx = f.context ? `, from “${f.context}”` : "";
      return `${head}${windowWords(f, "since")}${ctx}`;
    }
    case "first_played":
      return `First played${windowWords(f, "on or after")}`;
    case "last_played":
      return `Last played${windowWords(f, "on or after")}`;
    case "playlist":
      return `${f.in ? "In" : "Not in"} “${pl(f.name)}”`;
    case "liked":
      return f.in ? "In Liked Songs" : "Not in Liked Songs";
  }
}

/** The rule in plain sentences, one per line. `playlists` maps the user's words for a playlist
 *  to the playlist they resolved to, so the user sees which one was picked. */
export function restateRule(rule: DescribeRule, names: { playlists?: Record<string, string> } = {}): string[] {
  const pl = (words: string) => names.playlists?.[words] ?? words;
  const s = rule.source;
  const lines = [
    s.kind === "history"
      ? "From your listening history"
      : s.kind === "liked"
        ? "From your Liked Songs"
        : s.kind === "library"
          ? "From your whole library (Liked Songs and every playlist)"
          : `From “${pl(s.name)}”`,
    ...rule.filters.map((f) => filterWords(f, pl)),
  ];
  if (rule.sort) lines.push(SORT_WORDS[rule.sort.by][rule.sort.order]);
  lines.push(`Up to ${rule.limit} songs`);
  return lines;
}

/** What "unsupported" tells the user: written here, so the model's words never reach the page;
 *  `askedFor` is quoted only when validateRule found it in the user's own text. */
export function unsupportedMessage(askedFor: string | null): string {
  return (
    `Lazy Boy can't do ${askedFor ? `“${askedFor}”` : "that"} yet. It can pick songs from Liked Songs, a playlist, your library ` +
    "or your listening history, by title, artist, album, length, how often and when you played them, " +
    "where you played them from, and which playlists they're in."
  );
}

const NAME_CHARS = 60;

/** The default playlist name: the user's own words, tidied, cut at a word under 60 characters. */
export function defaultPlaylistName(text: string): string {
  let t = text.replace(/\s+/g, " ").trim();
  if (!t) return "Described playlist";
  t = t[0].toUpperCase() + t.slice(1);
  if (t.length <= NAME_CHARS) return t;
  const cut = t.slice(0, NAME_CHARS);
  const space = cut.lastIndexOf(" ");
  return (space > 20 ? cut.slice(0, space) : cut).trimEnd();
}
