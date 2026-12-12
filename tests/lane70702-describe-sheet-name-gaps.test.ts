// Lane 70702: a gap the hand-mutant pass over src/app/(app)/playlists/describe-playlist.tsx found.
// Renderer, fakes and helpers: copied unchanged from tests/lane70693-describe-sheet-edited-words.test.ts
// (lane 70174's hook-slot renderer via lane 70402; fetch and the action stubbed; no model call,
// no network), up to its first describe block.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, Fragment, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MAX_TEXT_CHARS } from "@/lib/ai/rule";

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
const html = () => renderToStaticMarkup(createElement(Fragment, null, tree));
const buttons = (label: string) => all((e) => e.type === "button" && textOf(e.props.children).trim() === label);
const button = (label: string) => {
  const b = buttons(label);
  expect(b, `button "${label}"`).toHaveLength(1);
  return b[0];
};
const textarea = () => all((e) => e.type === "textarea")[0];
const nameInput = () => all((e) => e.type === "input" && e.props["aria-label"] === "Playlist name")[0];
const dialog = () => all((e) => e.props.role === "dialog")[0];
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
/** A fetch that stays open until `release` is called. */
function held() {
  let release!: (r: Res) => void;
  answers.push(() => new Promise<Res>((r) => (release = r)));
  return (r: Res) => release(r);
}

const TEXT = "liked songs over 6 minutes";
const NAME = "Liked songs over 6 minutes";
const row = (n: number, plays: number | null = 3) => ({
  title: `Song ${n}`,
  artist: `Artist ${n}`,
  album: null,
  durationMs: 400_000,
  plays,
  uri: `spotify:track:t${String(n).padStart(4, "0")}`,
});
function preview(count: number, nUris: number, nRows = Math.min(nUris, 20), limit = 100) {
  const uris = Array.from({ length: nUris }, (_, k) => row(k).uri);
  return {
    ok: true,
    kind: "preview",
    restated: ["From Liked Songs", "Longer than 6:00"],
    count,
    limit,
    rows: Array.from({ length: nRows }, (_, k) => row(k, k === 0 ? 0 : k === 1 ? null : k)),
    uris,
    name: NAME,
  };
}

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


/** Press the primary footer button the way a user would after editing the words. */
function pressPrimary() {
  const create = buttons("Create playlist");
  if (create.length === 1 && !create[0].props.disabled) {
    create[0].props.onClick();
    render();
    return "create";
  }
  const again = buttons("Preview");
  if (again.length === 1 && !again[0].props.disabled) {
    again[0].props.onClick();
    render();
    return "preview";
  }
  return "none";
}

// Lane 70702's cases (hand mutants over describe-playlist.tsx after dc3bc172 and e535285a).
// describe-playlist.tsx:54 "True once the user has typed a name of their own; a new preview then
// keeps it." A box the user emptied, or left holding only spaces, holds no name of their own, so
// the next preview fills in its default name again (and Create, disabled on a blank name, comes back).
describe("70702 a blank name box is not a name of the user's own", () => {
  for (const blank of ["", "   "]) {
    it(`the name box emptied to ${JSON.stringify(blank)}: the next preview's default name fills it`, async () => {
      await openAndType();
      await previewWith(reply(200, preview(25, 25)));
      nameInput().props.onChange({ target: { value: "My run" } });
      render();
      nameInput().props.onChange({ target: { value: blank } });
      render();
      expect(button("Create playlist").props.disabled).toBe(true);
      textarea().props.onChange({ target: { value: "songs from Evening Run" } });
      render();
      await previewWith(reply(200, { ...preview(4, 4), name: "Songs from Evening Run" }));
      expect(nameInput().props.value).toBe("Songs from Evening Run");
      expect(pressPrimary()).toBe("create");
      expect(H.actionCalls).toEqual([["Songs from Evening Run", preview(4, 4).uris]]);
    });
  }
});
