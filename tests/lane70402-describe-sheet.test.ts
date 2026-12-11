// Lane 70402 (hand mutants over the Describe sheet, src/app/(app)/playlists/describe-playlist.tsx
// at cd3edbe): no test imported the file, so the request it sends, the branches after the fetch,
// the Create guards, the default name, the count line and the reset on close ran in no test.
//
// The repo has no DOM test environment: the component is called as a function with React's hooks
// stubbed (lane 70174's hook-slot renderer: useState with live setters, useRef, deps-aware
// useEffect, useTransition, one slot per call in call order, kept per component instance and
// dropped when the instance is not rendered, as React drops an unmounted subtree's state). The
// view is read back off the host elements and through react-dom/server's renderToStaticMarkup.
// Real: describe-playlist.tsx, home-recovery.ts (settleAction), format.ts, utils.ts.
// Stubbed: fetch (the preview route), createDescribedPlaylistAction (no Spotify, no store), the
// toast, the icons, window's key listeners. No model call, no network.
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

describe("70402 the request", () => {
  it("Enter sends one POST of the typed words; a second Enter or Preview while asking sends nothing", async () => {
    await openAndType();
    const release = held();
    const e = enter();
    expect(e.preventDefault).toHaveBeenCalled();
    render();
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0].url).toBe("/api/playlists/describe");
    expect(fetchCalls[0].init.method).toBe("POST");
    expect(JSON.parse(String(fetchCalls[0].init.body))).toEqual({ text: TEXT });
    // While asking: the button says so and is disabled, and no path sends a second request.
    const b = button("Working…");
    expect(b.props.disabled).toBe(true);
    expect(buttons("Preview")).toHaveLength(0);
    enter(); // a disabled button fires no click in a browser, so Enter is the only second path
    await flush();
    expect(fetchCalls).toHaveLength(1);
    release(reply(200, preview(3, 3)));
    await flush();
    expect(html()).toContain("3 songs match.");
  });

  it("Shift+Enter is a newline, and blank words send nothing", async () => {
    await openAndType();
    const e = enter(true);
    expect(e.preventDefault).not.toHaveBeenCalled();
    expect(fetchCalls).toHaveLength(0);
    textarea().props.onChange({ target: { value: "   " } });
    render();
    expect(button("Preview").props.disabled).toBe(true);
    enter();
    await flush();
    expect(fetchCalls).toHaveLength(0);
  });

  it("the text box stops at the route's limit and the name box at the action's 100", async () => {
    await openAndType();
    expect(textarea().props.maxLength).toBe(MAX_TEXT_CHARS);
    await previewWith(reply(200, preview(3, 3)));
    expect(nameInput().props.maxLength).toBe(100);
  });
});

describe("70402 the answer", () => {
  it("a preview shows the restated rule, the count, the rows, the rest and the server's default name", async () => {
    await openAndType();
    await previewWith(reply(200, preview(25, 25)));
    const h = html();
    expect(h).toContain("<li>From Liked Songs</li><li>Longer than 6:00</li>");
    expect(h).toContain("25 songs match.");
    expect(h).not.toContain("will be added");
    expect(all((e) => e.type === "li" && String(e.key ?? "").startsWith("spotify:track:"))).toHaveLength(20);
    expect(h).toContain("and 5 more");
    const side = (n: number) => {
      const li = all((e) => e.type === "li" && e.key === row(n).uri)[0];
      return textOf(all((e) => e.type === "span" && String(e.props.className).includes("tabular-nums"), li)[0]);
    };
    expect(side(0)).toBe("0 plays · 6:40"); // a song played zero times still says so
    expect(side(1)).toBe("6:40"); // unknown plays: the length alone
    expect(side(2)).toBe("2 plays · 6:40");
    expect(nameInput().props.value).toBe(NAME); // the route's defaultPlaylistName, not the raw text
    expect(button("Create playlist").props.disabled).toBe(false);
    expect(buttons("Preview")).toHaveLength(0);
    expect(buttons("preview again")).toHaveLength(1);
  });

  it("the count line at its boundaries", async () => {
    await openAndType();
    await previewWith(reply(200, preview(100, 100, 20, 100)));
    expect(html()).toContain("100 songs match.");
    expect(html()).not.toContain("will be added");
    await previewWith(reply(200, preview(1234, 98, 20, 100)));
    expect(html()).toContain("1,234 songs match; the first 98 will be added.");
    expect(textOf(all((e) => e.type === "p" && textOf(e.props.children).includes(" more"))[0])).toMatch(/^and 78 more\s*$/);
    await previewWith(reply(200, preview(1, 1)));
    expect(html()).toContain("1 song matches.");
    await previewWith(reply(200, preview(2, 2)));
    expect(html()).toContain("2 songs match.");
    expect(html()).not.toContain(" more<");
  });

  it("no match: no name box and no Create, the Preview button stays", async () => {
    await openAndType();
    await previewWith(reply(200, preview(0, 0)));
    expect(html()).toContain("No songs match.");
    expect(nameInput()).toBeUndefined();
    expect(buttons("Create playlist")).toHaveLength(0);
    expect(button("Preview").props.disabled).toBe(false);
  });

  it("a refusal is a muted note; an error is in the error color; neither offers Create", async () => {
    await openAndType();
    await previewWith(reply(200, { ok: true, kind: "unsupported", message: "Lazy Boy doesn't know a song's tempo." }));
    const note = paragraphs().find((p) => textOf(p.props.children) === "Lazy Boy doesn't know a song's tempo.");
    expect(note?.props.className).toContain("text-muted-foreground");
    expect(note?.props.className).not.toContain("text-destructive");
    expect(buttons("Create playlist")).toHaveLength(0);
    await previewWith(reply(422, { ok: false, error: "Lazy Boy couldn't use that: x Try rewording it." }));
    const err = paragraphs().find((p) => textOf(p.props.children) === "Lazy Boy couldn't use that: x Try rewording it.");
    expect(err?.props.className).toContain("text-destructive");
    expect(html()).not.toContain("tempo"); // the note is gone
    expect(button("Preview").props.disabled).toBe(false);
  });

  it("each failure shape reads as its own sentence", async () => {
    await openAndType();
    await previewWith(reply(401, { error: "unauthorized" }));
    expect(html()).toContain("You&#x27;re signed out. Sign in again to use this.");
    await previewWith(reply(403, { ok: false, error: "Spotify said no." }));
    expect(html()).toContain("Spotify said no.");
    expect(html()).not.toContain("signed out");
    await previewWith({ status: 502, json: async () => { throw new SyntaxError("<html>"); } });
    const bad = paragraphs().find((p) => textOf(p.props.children) === "Something went wrong. Try again.");
    expect(bad?.props.className).toContain("text-destructive"); // an error, not a refusal note
    answers.push(() => Promise.reject(new TypeError("Failed to fetch")));
    enter();
    await flush();
    expect(html()).toContain("Couldn&#x27;t reach the server. Try again.");
    expect(button("Preview").props.disabled).toBe(false); // asking ended
  });

  it("a new ask clears the last error, the last note and the last preview", async () => {
    await openAndType();
    await previewWith(reply(429, { ok: false, error: "You've used today's 20 descriptions." }));
    await previewWith(reply(200, preview(3, 3)));
    expect(html()).not.toContain("today&#x27;s 20");
    await previewWith(reply(200, { ok: true, kind: "unsupported", message: "No tempo here." }));
    await previewWith(reply(200, preview(4, 4)));
    expect(html()).not.toContain("No tempo here.");
    // While the next answer is pending, the old songs and their Create are gone.
    const release = held();
    button("preview again").props.onClick();
    await flush();
    expect(fetchCalls).toHaveLength(5);
    expect(html()).not.toContain("Song 0");
    expect(buttons("Create playlist")).toHaveLength(0);
    release(reply(200, preview(2, 2)));
    await flush();
    expect(html()).toContain("2 songs match.");
  });
});

describe("70402 Create", () => {
  it("sends the edited name and the preview's uris once, then toasts and closes", async () => {
    await openAndType();
    await previewWith(reply(200, preview(25, 25)));
    nameInput().props.onChange({ target: { value: "My mix" } });
    render();
    let settle!: (v: unknown) => void;
    H.action = () => new Promise((r) => (settle = r));
    button("Create playlist").props.onClick();
    render();
    expect(H.actionCalls).toEqual([["My mix", preview(25, 25).uris]]);
    const working = button("Working…");
    expect(working.props.disabled).toBe(true);
    settle({ ok: true, count: 25, name: "My mix", id: "p1" });
    await flush();
    expect(H.toasts).toEqual(['Saved 25 songs to "My mix"']);
    expect(dialog().props.className).toContain("den-closing");
    await flush(229);
    expect(dialog()).toBeDefined();
    await flush(1);
    expect(dialog()).toBeUndefined();
    expect(H.actionCalls).toHaveLength(1);
  });

  it("a refused Create shows its error and keeps the sheet; a thrown one says the server was unreachable", async () => {
    await openAndType();
    await previewWith(reply(200, preview(3, 3)));
    H.action = async () => ({ ok: false, error: "This playlist is already being created." });
    button("Create playlist").props.onClick();
    await flush(500);
    expect(html()).toContain("This playlist is already being created.");
    expect(dialog()).toBeDefined();
    expect(H.toasts).toEqual([]);
    H.action = () => Promise.reject(new Error("network"));
    button("Create playlist").props.onClick();
    await flush(500);
    expect(html()).toContain("Couldn&#x27;t reach the server — try again");
  });

  it("a blank name disables Create", async () => {
    await openAndType();
    await previewWith(reply(200, preview(3, 3)));
    nameInput().props.onChange({ target: { value: "   " } });
    render();
    expect(button("Create playlist").props.disabled).toBe(true);
    expect(H.actionCalls).toHaveLength(0);
  });
});

describe("70402 closing", () => {
  it("Escape glides the sheet out for 230 ms, then a reopen starts blank", async () => {
    await openAndType();
    await previewWith(reply(422, { ok: false, error: "Nope." }));
    await previewWith(reply(200, preview(3, 3)));
    for (const f of [...H.keys]) f({ key: "Escape" });
    render();
    expect(dialog().props.className).toContain("den-closing");
    await flush(229);
    expect(dialog()).toBeDefined();
    await flush(1);
    expect(dialog()).toBeUndefined();
    expect(H.keys.size).toBe(0); // the listener left with the sheet
    button("Describe").props.onClick();
    render();
    expect(textarea().props.value).toBe("");
    expect(html()).not.toContain("songs match");
    expect(nameInput()).toBeUndefined();
    expect(button("Preview").props.disabled).toBe(true);
  });

  it("the close button and the scrim close it too; other keys do not", async () => {
    await openAndType();
    for (const f of [...H.keys]) f({ key: "Enter" });
    await flush(300);
    expect(dialog()).toBeDefined();
    const closes = all((e) => e.type === "button" && e.props["aria-label"] === "Close");
    expect(closes).toHaveLength(2);
    closes[1].props.onClick();
    await flush(230);
    expect(dialog()).toBeUndefined();
    button("Describe").props.onClick();
    render();
    all((e) => e.type === "button" && e.props["aria-label"] === "Close")[0].props.onClick();
    await flush(230);
    expect(dialog()).toBeUndefined();
  });
});
