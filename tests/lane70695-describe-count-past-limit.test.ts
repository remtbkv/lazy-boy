// Lane 70695, finding 70694-2 (lane 70694's probe probes/lane70694-describe-count-past-limit.test.ts,
// turned into a test through the sheet). After 89cb7ab1's fresh rerun, runRule drops a picked song
// still unresolved from the count (describe-run.ts `count: songs.length - missed`), but the songs
// past the rule's limit stay counted unprobed. With one more match than the limit and one picked
// miss, count falls to the limit, the sheet's `preview.count > preview.limit` is false, and it says
// "N songs match." over N-1 uris: it promises a song Create never adds.
// Known answer: the number of songs the sheet's count line says Create adds equals the uris Create
// sends (createDescribedPlaylistAction's second argument), with or without an unresolved song.
//
// Renderer, fakes and helpers: copied from tests/lane70693-describe-sheet-edited-words.test.ts
// (itself copied from tests/lane70402-describe-sheet.test.ts, lane 70174's hook-slot renderer;
// fetch and the action stubbed), less the helpers this file does not use (html, nameInput,
// dialog, held, row, preview, the MAX_TEXT_CHARS and renderToStaticMarkup imports). runRule runs
// for real over stub loaders (no store, no model, no network).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, Fragment, type ReactElement, type ReactNode } from "react";
import type { DescribeLoaders } from "@/lib/ai/describe-run";
import type { DescribeRule } from "@/lib/ai/rule";
import type { DescribeTrackRow, LibraryIndex } from "@/lib/db";

type Slot = { v?: unknown; set?: (u: unknown) => void; ref?: { current: unknown }; deps?: unknown[]; cleanup?: void | (() => void) };
type Inst = { slots: Slot[]; i: number; seen: boolean };

const H = vi.hoisted(() => ({
  insts: new Map<string, Inst>(),
  cur: null as Inst | null,
  effects: [] as (() => void)[],
  dirty: false,
  keys: new Set<(e: { key: string }) => void>(),
  actionCalls: [] as unknown[][],
  action: null as null | ((name: string, uris: string[]) => Promise<unknown>),
  toasts: [] as string[],
}));

vi.mock("react", async (orig) => {
  const real = await orig<typeof import("react")>();
  const same = (a?: unknown[], b?: unknown[]) =>
    !!a && !!b && a.length === b.length && a.every((x, k) => Object.is(x, b[k]));
  const slot = () => {
    const inst = H.cur!;
    const k = inst.i++;
    return { inst, k };
  };
  const useState = (init: unknown) => {
    const { inst, k } = slot();
    if (!inst.slots[k]) {
      const s: Slot = { v: typeof init === "function" ? (init as () => unknown)() : init };
      s.set = (u: unknown) => {
        const nv = typeof u === "function" ? (u as (p: unknown) => unknown)(s.v) : u;
        if (!Object.is(nv, s.v)) {
          s.v = nv;
          H.dirty = true;
        }
      };
      inst.slots[k] = s;
    }
    return [inst.slots[k].v, inst.slots[k].set];
  };
  return {
    ...real,
    useState,
    useRef: (init: unknown) => {
      const { inst, k } = slot();
      inst.slots[k] ??= { ref: { current: init } };
      return inst.slots[k].ref;
    },
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
      const { inst, k } = slot();
      const s = inst.slots[k];
      if (s && deps && same(s.deps, deps)) return;
      inst.slots[k] = { deps, cleanup: s?.cleanup };
      H.effects.push(() => {
        const sl = inst.slots[k];
        if (typeof sl.cleanup === "function") sl.cleanup();
        sl.cleanup = fn();
      });
    },
    // React 19: startTransition runs the async action at once; isPending holds until it settles.
    useTransition: () => {
      const [pending, setPending] = useState(false) as [boolean, (v: boolean) => void];
      const start = (fn: () => unknown) => {
        setPending(true);
        void Promise.resolve(fn()).finally(() => setPending(false));
      };
      return [pending, start];
    },
  };
});

vi.mock("lucide-react", () => ({ MessageSquareText: () => null, X: () => null }));
vi.mock("@/lib/toast", () => ({
  toast: { success: (m: string) => void H.toasts.push(m), error: (m: string) => void H.toasts.push(`error:${m}`) },
}));
vi.mock("@/app/(app)/actions", () => ({
  createDescribedPlaylistAction: (name: string, uris: string[]) => {
    H.actionCalls.push([name, uris]);
    return H.action!(name, uris);
  },
}));

const { DescribePlaylist } = await import("@/app/(app)/playlists/describe-playlist");

// ---- the renderer ----

let tree: ReactNode = null;

function expand(node: ReactNode, path: string): ReactNode {
  if (node === null || node === undefined || typeof node === "boolean") return null;
  if (typeof node === "string" || typeof node === "number") return node;
  if (Array.isArray(node)) return node.map((n, k) => expand(n as ReactNode, `${path}.${k}`));
  const el = node as ReactElement<{ children?: ReactNode }>;
  if (el.type === Fragment) return createElement(Fragment, { key: el.key }, expand(el.props.children, `${path}.f`));
  if (typeof el.type === "function") {
    const fn = el.type as (p: unknown) => ReactNode;
    const p = `${path}/${fn.name}`;
    let inst = H.insts.get(p);
    if (!inst) H.insts.set(p, (inst = { slots: [], i: 0, seen: true }));
    inst.seen = true;
    inst.i = 0;
    const prev = H.cur;
    H.cur = inst;
    const out = fn(el.props);
    H.cur = prev;
    return expand(out, p);
  }
  return createElement(el.type as string, { ...el.props, key: el.key }, expand(el.props.children, `${path}.c`));
}

function render() {
  for (let n = 0; n < 50; n++) {
    for (const inst of H.insts.values()) inst.seen = false;
    H.dirty = false;
    H.effects = [];
    tree = expand(createElement(DescribePlaylist), "root");
    for (const [p, inst] of H.insts) {
      if (inst.seen) continue;
      for (const s of inst.slots) if (typeof s?.cleanup === "function") s.cleanup();
      H.insts.delete(p);
    }
    const effs = H.effects;
    H.effects = [];
    for (const e of effs) e();
    if (!H.dirty) return;
  }
  throw new Error("render loop");
}

async function flush(ms = 0) {
  for (let k = 0; k < 5; k++) await vi.advanceTimersByTimeAsync(k === 0 ? ms : 0);
  render();
}

type El = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
function all(pred: (e: El) => boolean, node: ReactNode = tree, out: El[] = []): El[] {
  if (Array.isArray(node)) for (const n of node) all(pred, n as ReactNode, out);
  else if (node && typeof node === "object") {
    const e = node as El;
    if (pred(e)) out.push(e);
    all(pred, e.props.children, out);
  }
  return out;
}
const textOf = (n: ReactNode): string =>
  Array.isArray(n) ? n.map(textOf).join("") : n && typeof n === "object" ? textOf((n as El).props.children) : n == null || typeof n === "boolean" ? "" : String(n);
const buttons = (label: string) => all((e) => e.type === "button" && textOf(e.props.children).trim() === label);
const button = (label: string) => {
  const b = buttons(label);
  expect(b, `button "${label}"`).toHaveLength(1);
  return b[0];
};
const textarea = () => all((e) => e.type === "textarea")[0];
const paragraphs = () => all((e) => e.type === "p");

// ---- the fake route ----

type Res = { status: number; json: () => Promise<unknown> };
const reply = (status: number, body: unknown): Res => ({ status, json: async () => body });
let fetchCalls: { url: string; init: RequestInit }[] = [];
let answers: (() => Promise<Res>)[] = [];
const fetchStub = (url: string, init: RequestInit) => {
  fetchCalls.push({ url, init });
  const next = answers.shift();
  if (!next) return new Promise<Res>(() => {});
  return next();
};

const TEXT = "liked songs over 6 minutes";
const NAME = "Liked songs over 6 minutes";

async function openAndType(t = TEXT) {
  render();
  button("Describe").props.onClick();
  render();
  textarea().props.onChange({ target: { value: t } });
  render();
}
const enter = (shiftKey = false) => {
  const e = { key: "Enter", shiftKey, preventDefault: vi.fn() };
  (textarea().props.onKeyDown as (e: unknown) => void)(e);
  return e;
};
async function previewWith(r: Res) {
  answers.push(async () => r);
  enter();
  await flush();
}

beforeEach(() => {
  vi.useFakeTimers();
  H.insts.clear();
  H.keys.clear();
  H.actionCalls = [];
  H.toasts = [];
  H.action = async (name, uris) => ({ ok: true, count: uris.length, name, id: "p1" });
  fetchCalls = [];
  answers = [];
  vi.stubGlobal("fetch", fetchStub);
  vi.stubGlobal("window", {
    addEventListener: (t: string, f: (e: { key: string }) => void) => t === "keydown" && H.keys.add(f),
    removeEventListener: (t: string, f: (e: { key: string }) => void) => t === "keydown" && H.keys.delete(f),
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// ---- lane 70694's probe, its run fed through the sheet ----

vi.mock("next/server", () => ({ after: () => {} }));
const { runRule } = await import("@/lib/ai/describe-run");

const ARTIST = "Quill Arden 70694";
const payload = (titles: string[]): LibraryIndex => ({
  images: [],
  albums: [],
  playlists: [],
  tracks: titles.map((t): LibraryIndex["tracks"][number] => [t, ARTIST, -1, -1, []]),
});
const trackRow = (title: string): DescribeTrackRow => ({
  uri: `spotify:track:${title.replace(/\W/g, "")}`,
  title,
  artist: ARTIST,
  album: null,
  durationMs: 200_000,
});
/** The library payload holds `titles`; the identity probe finds only `resolvable`, fresh or not. */
const loaders = (lib: LibraryIndex, probe: DescribeTrackRow[]): DescribeLoaders => ({
  playlists: async () => [],
  playlistTracks: async () => [],
  liked: async () => [],
  library: async () => lib,
  history: async () => ({ images: [], albums: [], sources: [], tracks: [], plays: [] }),
  tracksByIdentity: async (keys) =>
    probe.filter((r) => keys.some((k) => k.name.toLowerCase() === r.title.toLowerCase())),
  rowsRead: () => 0,
});

/** The count line, and the number of songs it says Create adds: "N songs match; the first M will
 *  be added." → M, "N songs match." / "1 song matches." → N, "No songs match." → 0. */
function sheetSays(): { line: string; adds: number } {
  const line = paragraphs()
    .map((p) => textOf(p.props.children).trim())
    .find((t) => /songs? match/.test(t));
  expect(line, "the count line").toBeDefined();
  if (line === "No songs match.") return { line, adds: 0 };
  const m = /the first ([\d,]+) will be added\.$/.exec(line!) ?? /^([\d,]+) (?:songs match|song matches)\.$/.exec(line!);
  expect(m, line).not.toBeNull();
  return { line: line!, adds: Number(m![1].replace(/,/g, "")) };
}

/** runRule over the stub store, its result shaped as route.ts answers it, shown in the sheet; then
 *  Create pressed when the sheet offers it. */
async function sheetOver(limit: number, titles: string[], resolvable: string[]) {
  const rule: DescribeRule = { source: { kind: "library" }, filters: [], limit };
  const r = await runRule(rule, loaders(payload(titles), resolvable.map(trackRow)), { offsetMin: 0 });
  if (!r.ok) throw new Error(r.error);
  await openAndType();
  await previewWith(
    reply(200, {
      ok: true,
      kind: "preview",
      restated: ["From your library", `Up to ${limit} songs`],
      count: r.count,
      limit,
      rows: r.rows.slice(0, 20),
      uris: r.uris,
      name: NAME,
    }),
  );
  const says = sheetSays();
  const create = buttons("Create playlist");
  if (create.length === 1 && !create[0].props.disabled) {
    create[0].props.onClick();
    await flush();
  }
  const saved = (H.actionCalls[0]?.[1] as string[] | undefined) ?? [];
  console.log(
    `lane70695: limit=${limit} matches=${titles.length} count=${r.count} uris=${r.uris.length} sheet="${says.line}" create saved ${saved.length}`,
  );
  return { r, says, saved };
}

describe("70694-2 the sheet's count against the uris Create saves", () => {
  it("one more match than the limit, a picked song unresolved even fresh: the sheet promises what Create saves", async () => {
    const { r, says, saved } = await sheetOver(2, ["Tin Lantern", "Gone Song", "Brass Gate"], ["Tin Lantern", "Brass Gate"]);
    expect(saved).toEqual(r.uris);
    expect(says.adds).toBe(saved.length);
  });

  it("limit 1, two matches, the picked one unresolved: the sheet promises none, and no Create", async () => {
    const { says, saved } = await sheetOver(1, ["Gone Song", "Brass Gate"], ["Brass Gate"]);
    expect(saved).toEqual([]);
    expect(buttons("Create playlist")).toHaveLength(0);
    expect(says.adds).toBe(0);
  });

  it("control: past the limit, every picked song resolves: the first `limit` songs, as many as Create saves", async () => {
    const { r, says, saved } = await sheetOver(2, ["Tin Lantern", "Gone Song", "Brass Gate"], ["Tin Lantern", "Gone Song", "Brass Gate"]);
    expect(r.count).toBe(3);
    expect(saved).toEqual(r.uris);
    expect(saved).toHaveLength(2);
    expect(says.line).toBe("3 songs match; the first 2 will be added.");
    expect(says.adds).toBe(2);
  });

  it("control: within the limit, every song resolves: N songs match and Create saves N", async () => {
    const { says, saved } = await sheetOver(5, ["Tin Lantern", "Gone Song", "Brass Gate"], ["Tin Lantern", "Gone Song", "Brass Gate"]);
    expect(saved).toHaveLength(3);
    expect(says.line).toBe("3 songs match.");
    expect(says.adds).toBe(3);
  });
});
