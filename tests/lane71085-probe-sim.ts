// Lane 71085, unit 2 harness: a scripted timeline of DOM states, image load/error events, frames,
// keystrokes (start a probe, cancelling the previous one as den-home.tsx:702-705's effect cleanup
// does) and cancels (the box cleared), run against the real startSearchProbe with stubbed globals
// (the clock, requestAnimationFrame ids that cancelAnimationFrame removes, window, document, the
// results container and its <img>s, as lane70176's stub), and against a reference model written
// from search-perf.ts's comments. Not a test file itself: the seeded and fixed-seed tests import it.
import { vi } from "vitest";

export type Index = "memory" | "idb" | "fetching" | "fallback";
export type ImgInit = { id: number; complete: boolean; nw: number; top: number; bottom: number };
export type Patch =
  | { k: "present"; v: boolean }
  | { k: "query"; v: string | undefined }
  | { k: "rows"; v: string | undefined }
  | { k: "hydrated"; v: string | undefined }
  | { k: "addImg"; img: ImgInit }
  | { k: "removeImg"; id: number }
  | { k: "moveImg"; id: number; top: number; bottom: number }
  | { k: "clearImgs" }
  | { k: "requestImg"; id: number }; // the browser starts fetching it: complete false until its load or error
export type Act =
  | { t: "frame"; at: number }
  | { t: "dom"; at: number; p: Patch }
  | { t: "img"; at: number; id: number; kind: "load" | "error" }
  | { t: "start"; at: number; q: string; index: Index }
  | { t: "cancel"; at: number };

export const INNER_HEIGHT = 800;
const onScreen = (top: number, bottom: number) => top < INNER_HEIGHT && bottom > 0;

// ---------------------------------------------------------------- generator
export function mulberry32(a: number) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DTS = [16, 16, 16, 16, 16, 16, 17, 17, 33, 8, 100, 100, 1000, 5000];
const POS: [number, number][] = [
  [10, 74],
  [100, 164],
  [700, 764],
  [799, 863], // on: top < 800
  [-63, 1], // on: bottom > 0
  [800, 864], // off: top == innerHeight
  [-64, 0], // off: bottom == 0
  [900, 964],
  [-200, -136],
];

export function genScript(r: () => number): Act[] {
  const pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)];
  const word = pick(["bitter", "abc", "rain", "zeal"]);
  const acts: Act[] = [];
  let T = 1000;
  let nextImg = 1;
  let imgsInDom: number[] = [];
  // pending image events: gap index → list of (id, kind)
  const pend = new Map<number, { id: number; kind: "load" | "error" }[]>();
  let gap = 0;
  let keys = 0;
  let lastStart = 1000;
  let qNow = "";
  let qPrev = "";
  const nFrames = 10 + Math.floor(r() * 60);
  const huge = r() < 0.08; // some cases pass the 20 s bound with live DOM changes
  const emitGap = (dt: number, live: boolean) => {
    const evs: { off: number; a: (at: number) => Act }[] = [];
    const slot = () => 1 + Math.floor(r() * (dt - 1));
    for (const e of pend.get(gap) ?? []) evs.push({ off: slot(), a: (at) => ({ t: "img", at, id: e.id, kind: e.kind }) });
    pend.delete(gap);
    if (live) {
      const local: ((at: number) => Act)[] = [];
      const dom = (p: Patch) => local.push((at) => ({ t: "dom", at, p }));
      if (gap === 0 || (keys < 6 && r() < 0.14)) {
        // a keystroke: React commits the new query (usually) and then the effect starts a probe
        qPrev = qNow;
        const rr = r();
        qNow = rr < 0.15 && qNow ? qNow : rr < 0.25 ? "zz" : word.slice(0, Math.min(word.length, keys + 1));
        keys++;
        if (r() < 0.7) {
          dom({ k: "present", v: true });
          dom({ k: "query", v: qNow });
          if (r() < 0.5) dom({ k: "rows", v: pick(["0", "1", "3", "12"]) });
          if (r() < 0.5) dom({ k: "hydrated", v: pick(["0", "1", "1", "x"]) });
        }
        const q = qNow;
        const index = pick<Index>(["memory", "idb", "fetching", "fallback"]);
        local.push((at) => ({ t: "start", at, q, index }));
      } else if (r() < 0.03) {
        local.push((at) => ({ t: "cancel", at }));
        if (r() < 0.7) dom({ k: "present", v: false });
      }
      if (r() < 0.05) dom({ k: "present", v: r() < 0.7 });
      if (r() < 0.15) dom({ k: "query", v: qNow });
      if (r() < 0.05) dom({ k: "query", v: qPrev });
      if (r() < 0.03) dom({ k: "query", v: pick([undefined, "", "other"]) });
      if (r() < 0.15) dom({ k: "rows", v: pick([undefined, "0", "1", "3", "12"]) });
      if (r() < 0.15) dom({ k: "hydrated", v: pick([undefined, "0", "1", "1", "x"]) });
      const nAdd = r() < 0.3 ? 1 + Math.floor(r() * 3) : 0;
      for (let i = 0; i < nAdd; i++) {
        const id = nextImg++;
        const [top, bottom] = pick(POS);
        const s = r();
        const st = s < 0.4 ? "loaded" : s < 0.85 ? "loading" : "broken";
        dom({ k: "addImg", img: { id, complete: st !== "loading", nw: st === "loaded" ? 64 : 0, top, bottom } });
        imgsInDom.push(id);
        if (st === "loading" && r() < 0.88) {
          const g = gap + Math.floor(r() * 16);
          const kind = r() < 0.7 ? "load" : "error";
          pend.set(g, [...(pend.get(g) ?? []), { id, kind }]);
        }
      }
      if (imgsInDom.length && r() < 0.1) {
        const id = pick(imgsInDom);
        imgsInDom = imgsInDom.filter((x) => x !== id);
        dom({ k: "removeImg", id });
      }
      if (imgsInDom.length && r() < 0.12) {
        const [top, bottom] = pick(POS);
        dom({ k: "moveImg", id: pick(imgsInDom), top, bottom });
      }
      if (imgsInDom.length && r() < 0.03) {
        imgsInDom = [];
        dom({ k: "clearImgs" });
      }
      // local acts keep their order, at increasing offsets inside the gap
      let off = 0;
      for (const a of local) {
        off = Math.min(dt - 1, off + 1 + Math.floor(r() * 2));
        evs.push({ off, a });
      }
    }
    evs.sort((x, y) => x.off - y.off);
    for (const e of evs) {
      const at = T + e.off;
      const a = e.a(at);
      if (a.t === "start") lastStart = at;
      acts.push(a);
    }
    T += dt;
    acts.push({ t: "frame", at: T });
    gap++;
  };
  for (let f = 0; f < nFrames; f++) emitGap(huge && r() < 0.3 ? 5000 : pick(DTS), true);
  // tail: frozen DOM, pending image events still fire, frames until every probe is past 20 s
  while (T <= lastStart + 23_000) emitGap(1000, false);
  for (let i = 0; i < 4; i++) emitGap(16, false);
  return acts;
}

// ---------------------------------------------------------------- the real code under stubs
export type RealOut = {
  logs: { owner: number; line: string; frame: number }[];
  starts: number;
  cancelledBeforeLog: Set<number>;
  // per probe: frame index at which it ended (its log frame, or the last frame before its cancel)
  endFrame: Map<number, number>;
  liveAtEnd: Map<number, number>; // the probe's live rAF ids right after it ended
  liveAfter2: Map<number, number>; // ... once two more frames have run
  callbacksAfter2: Map<number, number>; // callbacks of the probe run later than end + 2 frames
};

type StubImg = {
  complete: boolean;
  naturalWidth: number;
  _top: number;
  _bottom: number;
  _l: { type: string; f: () => void; once: boolean }[];
  addEventListener: (type: string, f: () => void, o?: { once?: boolean }) => void;
  getBoundingClientRect: () => { top: number; bottom: number };
};

export function runReal(script: Act[], start: (q: string, i: Index) => () => void): RealOut {
  let now = 0;
  let nextId = 1;
  let owner = -1;
  let frameNo = -1;
  const frames = new Map<number, { cb: (t: number) => void; owner: number }>();
  const logs: RealOut["logs"] = [];
  vi.stubGlobal("performance", { now: () => now });
  vi.stubGlobal("requestAnimationFrame", (cb: (t: number) => void) => {
    const id = nextId++;
    frames.set(id, { cb, owner });
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => void frames.delete(id));
  vi.stubGlobal("window", { innerHeight: INNER_HEIGHT });
  const dom = { present: false, query: undefined as string | undefined, rows: undefined as string | undefined, hydrated: undefined as string | undefined, imgs: [] as number[] };
  const pool = new Map<number, StubImg>();
  const el = {
    get dataset() {
      const d: Record<string, string> = {};
      if (dom.query !== undefined) d.query = dom.query;
      if (dom.rows !== undefined) d.rows = dom.rows;
      if (dom.hydrated !== undefined) d.hydrated = dom.hydrated;
      return d;
    },
    querySelectorAll: (sel: string) => (sel === "img" ? dom.imgs.map((id) => pool.get(id)!) : []),
  };
  vi.stubGlobal("document", { querySelector: (sel: string) => (sel === "[data-search-results]" && dom.present ? el : null) });
  vi.spyOn(console, "log").mockImplementation((s: string) => void logs.push({ owner, line: s, frame: frameNo }));

  const cancels: (() => void)[] = [];
  let current = -1;
  const logged = new Set<number>();
  const cancelledBeforeLog = new Set<number>();
  const endFrame = new Map<number, number>();
  const liveAtEnd = new Map<number, number>();
  const liveAfter2 = new Map<number, number>();
  const callbacksAfter2 = new Map<number, number>();
  const live = (o: number) => [...frames.values()].filter((f) => f.owner === o).length;
  const doCancel = () => {
    if (current < 0) return;
    const i = current;
    cancels[i]();
    if (!logged.has(i)) {
      cancelledBeforeLog.add(i);
      endFrame.set(i, frameNo);
      liveAtEnd.set(i, live(i));
    }
    current = -1;
  };
  for (const a of script) {
    now = a.at;
    if (a.t === "frame") {
      frameNo++;
      const ids = [...frames.keys()];
      for (const id of ids) {
        const f = frames.get(id);
        if (!f) continue; // cancelled earlier in this frame
        frames.delete(id);
        const e = endFrame.get(f.owner);
        if (e !== undefined && frameNo > e + 2) callbacksAfter2.set(f.owner, (callbacksAfter2.get(f.owner) ?? 0) + 1);
        owner = f.owner;
        const before = logs.length;
        f.cb(now);
        if (logs.length > before && !logged.has(owner)) {
          logged.add(owner);
          if (!endFrame.has(owner)) endFrame.set(owner, frameNo);
        }
        owner = -1;
      }
      for (const [o, e] of endFrame) {
        if (frameNo === e && !liveAtEnd.has(o)) liveAtEnd.set(o, live(o));
        if (frameNo === e + 2) liveAfter2.set(o, live(o));
      }
    } else if (a.t === "start") {
      doCancel();
      const i = cancels.length;
      owner = i;
      cancels.push(start(a.q, a.index));
      owner = -1;
      current = i;
    } else if (a.t === "cancel") {
      doCancel();
    } else if (a.t === "img") {
      const im = pool.get(a.id);
      if (!im || im.complete) continue;
      im.complete = true;
      im.naturalWidth = a.kind === "load" ? 64 : 0;
      const fire = im._l.filter((l) => l.type === a.kind);
      im._l = im._l.filter((l) => !(l.type === a.kind && l.once));
      fire.forEach((l) => l.f());
    } else {
      const p = a.p;
      if (p.k === "present") dom.present = p.v;
      else if (p.k === "query") dom.query = p.v;
      else if (p.k === "rows") dom.rows = p.v;
      else if (p.k === "hydrated") dom.hydrated = p.v;
      else if (p.k === "addImg") {
        const im: StubImg = {
          complete: p.img.complete,
          naturalWidth: p.img.nw,
          _top: p.img.top,
          _bottom: p.img.bottom,
          _l: [],
          addEventListener: (type, f, o) => void im._l.push({ type, f, once: !!o?.once }),
          getBoundingClientRect: () => ({ top: im._top, bottom: im._bottom }),
        };
        pool.set(p.img.id, im);
        dom.imgs.push(p.img.id);
      } else if (p.k === "removeImg") dom.imgs = dom.imgs.filter((x) => x !== p.id);
      else if (p.k === "moveImg") {
        const im = pool.get(p.id);
        if (im) {
          im._top = p.top;
          im._bottom = p.bottom;
        }
      } else if (p.k === "clearImgs") dom.imgs = [];
      else if (p.k === "requestImg") {
        const im = pool.get(p.id);
        if (im) {
          im.complete = false;
          im.naturalWidth = 0;
        }
      }
    }
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  return { logs, starts: cancels.length, cancelledBeforeLog, endFrame, liveAtEnd, liveAfter2, callbacksAfter2 };
}

// ---------------------------------------------------------------- the reference model
// From search-perf.ts's comments: :10 and :109 a mark counts at the second frame after the tick
// that saw the change; :41-43 one line, only the last probe in a burst, none after cancel; :116-117
// only our query's container counts; :127-129 only on-screen images; :86 a broken image
// resolves too; :94-99 art floored at paint; :136-140 artAll after the visible set held (the
// frame count, 3, and "held" = same count, all loaded, are the code's constant, no comment gives
// a number); :124-126 hydrated "x" answers with a dash; :146-148 rows on screen wait for paint;
// :150 the 20 s bound. `broken`: "comment" = an image already broken when first seen resolves,
// as :86 says, on the next frame that still sees it complete (lane 71122's guard against a lazy
// image not yet requested), and a line whose paint mark never landed carries no art number (:100-101);
// "code" = the image waits for an event and art keeps its number without paint, as search-perf.ts
// did before lane 71122 (findings 71085-1 and 71085-3; a diagnostic run).
// lateArt (an observation, not a promise): the probe logged an artAll while the visible set in
// its finishing frame held an image that loaded later than that artAll, or was still loading.
export type ModelOut = { line: Map<number, string | null>; finishFrame: Map<number, number | null>; lateArt: Map<number, string> };

export function model(script: Act[], broken: "comment" | "code"): ModelOut {
  type P = {
    q: string; index: Index; t0: number; done: boolean; cancelled: boolean;
    ft: number[]; jp: number | null; js: number | null; rows: number;
    tracked: Map<number, number | null>; art1: number | null; artAll: number | null; stable: number; last: number;
  };
  const ps: P[] = [];
  const line = new Map<number, string | null>();
  const finishFrame = new Map<number, number | null>();
  const lateArt = new Map<number, string>();
  let current = -1;
  let frameNo = -1;
  const dom = { present: false, query: undefined as string | undefined, rows: undefined as string | undefined, hydrated: undefined as string | undefined, imgs: [] as number[] };
  const imgs = new Map<number, { complete: boolean; nw: number; top: number; bottom: number }>();
  const cancel = () => {
    if (current >= 0 && !ps[current].done) {
      ps[current].cancelled = true;
      line.set(current, null);
      finishFrame.set(current, null);
    }
    current = -1;
  };
  for (const a of script) {
    if (a.t === "start") {
      cancel();
      ps.push({ q: a.q, index: a.index, t0: a.at, done: false, cancelled: false, ft: [], jp: null, js: null, rows: 0, tracked: new Map(), art1: null, artAll: null, stable: 0, last: -1 });
      current = ps.length - 1;
    } else if (a.t === "cancel") cancel();
    else if (a.t === "img") {
      const im = imgs.get(a.id);
      if (!im || im.complete) continue;
      im.complete = true;
      im.nw = a.kind === "load" ? 64 : 0;
      for (const p of ps) if (p.tracked.has(a.id) && p.tracked.get(a.id) === null) p.tracked.set(a.id, a.at);
    } else if (a.t === "dom") {
      const p = a.p;
      if (p.k === "present") dom.present = p.v;
      else if (p.k === "query") dom.query = p.v;
      else if (p.k === "rows") dom.rows = p.v;
      else if (p.k === "hydrated") dom.hydrated = p.v;
      else if (p.k === "addImg") {
        imgs.set(p.img.id, { complete: p.img.complete, nw: p.img.nw, top: p.img.top, bottom: p.img.bottom });
        dom.imgs.push(p.img.id);
      } else if (p.k === "removeImg") dom.imgs = dom.imgs.filter((x) => x !== p.id);
      else if (p.k === "moveImg") {
        const im = imgs.get(p.id);
        if (im) Object.assign(im, { top: p.top, bottom: p.bottom });
      } else if (p.k === "clearImgs") dom.imgs = [];
      else if (p.k === "requestImg") {
        const im = imgs.get(p.id);
        if (im) Object.assign(im, { complete: false, nw: 0 });
      }
    } else {
      frameNo++;
      const T = a.at;
      ps.forEach((p, i) => {
        if (p.done || p.cancelled) return;
        p.ft.push(T);
        const j = p.ft.length; // 1-based tick number
        const paintAt = (jj: number | null) => (jj != null && j >= jj + 2 ? p.ft[jj + 1] : null);
        let fin = false;
        if (dom.present && dom.query === p.q) {
          p.rows = Number(dom.rows ?? 0);
          if (p.jp == null) p.jp = j;
          if (p.js == null && dom.hydrated === "1") p.js = j;
          const answered = paintAt(p.js) != null || dom.hydrated === "x";
          const shown = dom.imgs.filter((id) => {
            const im = imgs.get(id)!;
            return onScreen(im.top, im.bottom);
          });
          for (const id of shown) {
            const im = imgs.get(id)!;
            if (p.tracked.has(id)) {
              if (broken === "comment" && p.tracked.get(id) === null && im.complete) p.tracked.set(id, T);
              continue;
            }
            if (im.complete && im.nw > 0) p.tracked.set(id, T);
            else p.tracked.set(id, null);
          }
          const times = shown.map((id) => p.tracked.get(id) ?? null);
          const known = times.filter((t): t is number => t != null);
          if (p.art1 == null && known.length) p.art1 = Math.min(...known);
          if (shown.length > 0 && known.length === shown.length) {
            p.stable = shown.length === p.last ? p.stable + 1 : 0;
            p.last = shown.length;
            if (p.stable >= 3 && p.artAll == null) p.artAll = Math.max(...known);
          } else {
            p.stable = 0;
            p.last = shown.length;
          }
          const artDone = shown.length === 0 ? answered : p.artAll != null;
          if (answered && artDone && paintAt(p.jp) != null) fin = true;
          if (fin && p.artAll != null && times.some((t) => t == null || t > p.artAll!))
            lateArt.set(i, `artAll raw ${p.artAll - p.t0}ms, visible at finish ${JSON.stringify(times.map((t) => (t == null ? null : t - p.t0)))}`);
        }
        if (!fin && T - p.t0 > 20_000) fin = true;
        if (fin) {
          p.done = true;
          const painted = paintAt(p.jp);
          const stats = paintAt(p.js);
          let art1 = p.art1;
          let artAll = p.artAll;
          if (painted != null) {
            if (art1 != null) art1 = Math.max(art1, painted);
            if (artAll != null) artAll = Math.max(artAll, painted);
          } else if (broken === "comment") {
            art1 = artAll = null; // :94-96, :100-101 art appears with its row; GOTCHAS "a dash means it never arrived"
          }
          const rel = (t: number | null) => (t == null ? "—" : `${Math.round(t - p.t0)}ms`);
          line.set(i, `[lb-perf] “${p.q}” rows=${p.rows} paint=${rel(painted)} art1=${rel(art1)} artAll=${rel(artAll)} stats=${rel(stats)} index=${p.index}`);
          finishFrame.set(i, frameNo);
        }
      });
    }
  }
  ps.forEach((p, i) => {
    if (!line.has(i)) {
      line.set(i, null);
      finishFrame.set(i, null);
    }
  });
  return { line, finishFrame, lateArt };
}

// ---------------------------------------------------------------- the properties
const num = (line: string, k: string) => {
  const m = line.match(new RegExp(`${k}=(\\d+)ms`));
  return m ? Number(m[1]) : null;
};
const dash = (line: string, k: string) => new RegExp(`${k}=—`).test(line);

export type Verdict = { kind: string; probe: number; detail: string } | null;

export function check(script: Act[], real: RealOut, m: ModelOut): Verdict {
  const per = new Map<number, RealOut["logs"]>();
  for (const l of real.logs) per.set(l.owner, [...(per.get(l.owner) ?? []), l]);
  for (const l of real.logs) if (l.owner < 0) return { kind: "unowned-log", probe: -1, detail: l.line };
  for (let i = 0; i < real.starts; i++) {
    const ls = per.get(i) ?? [];
    if (ls.length > 1) return { kind: "logs-twice", probe: i, detail: ls.map((l) => l.line).join(" / ") };
    if (ls.length && real.cancelledBeforeLog.has(i) && ls[0].frame >= real.endFrame.get(i)!) {
      // a log at or after the cancel (endFrame for a cancel is the last frame before it)
      if (ls[0].frame > real.endFrame.get(i)!) return { kind: "log-after-cancel", probe: i, detail: ls[0].line };
    }
    const want = m.line.get(i) ?? null;
    const got = ls[0]?.line ?? null;
    if (got !== want) {
      const fields = ["rows", "paint", "art1", "artAll", "stats", "index"];
      const diff = got && want ? fields.filter((f) => got.match(new RegExp(`${f}=(\\S+)`))?.[1] !== want.match(new RegExp(`${f}=(\\S+)`))?.[1]) : [got ? "logged" : "silent"];
      return { kind: `line:${diff.join("+")}`, probe: i, detail: `got ${got} | model ${want}` };
    }
    if (got && ls[0].frame !== m.finishFrame.get(i)) return { kind: "finish-frame", probe: i, detail: `got frame ${ls[0].frame}, model ${m.finishFrame.get(i)}` };
    if (got) {
      const p = num(got, "paint");
      for (const k of ["art1", "artAll"]) {
        const a = num(got, k);
        if (p != null && a != null && a < p) return { kind: "art-before-paint", probe: i, detail: got };
      }
    }
    if (real.endFrame.has(i)) {
      if ((real.liveAfter2.get(i) ?? 0) > 0) return { kind: "live-raf-after-2-frames", probe: i, detail: `${real.liveAfter2.get(i)} ids` };
      if ((real.callbacksAfter2.get(i) ?? 0) > 0) return { kind: "callback-after-2-frames", probe: i, detail: `${real.callbacksAfter2.get(i)} callbacks` };
    }
  }
  return null;
}

// observations, not promises: art numbers on a line whose paint is a dash; live ids at the end
export function observe(real: RealOut) {
  let artWithoutPaint = 0;
  let liveAtEndProbes = 0;
  let liveAtEndMax = 0;
  for (const l of real.logs) if (dash(l.line, "paint") && (num(l.line, "art1") != null || num(l.line, "artAll") != null)) artWithoutPaint++;
  for (const [, n] of real.liveAtEnd) {
    if (n > 0) liveAtEndProbes++;
    liveAtEndMax = Math.max(liveAtEndMax, n);
  }
  return { artWithoutPaint, liveAtEndProbes, liveAtEndMax, ended: real.liveAtEnd.size };
}

// shrink: drop single actions (never the frames' order) while the same kind of failure holds
export function shrink(script: Act[], fails: (s: Act[]) => string | null): Act[] {
  const kind = fails(script);
  let cur = script;
  let progress = true;
  while (progress) {
    progress = false;
    for (let i = cur.length - 1; i >= 0; i--) {
      const cand = cur.slice(0, i).concat(cur.slice(i + 1));
      if (!cand.some((a) => a.t === "start")) continue;
      if (fails(cand) === kind) {
        cur = cand;
        progress = true;
      }
    }
  }
  return cur;
}
