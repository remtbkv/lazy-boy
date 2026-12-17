// Lane 71076: seeded simulation of src/lib/search-pair.ts. The runner drives a real SearchPair with
// scripted deferred fetches and an injected clock and records one ordered trace (acts, deps calls,
// histGen writes, patch/held answers). check() replays that trace against a reference model written
// from the file's comments (REPORT.md quotes them) and labels every mismatch.
import { SearchPair } from "@/lib/search-pair";

export const RETRY = 30_000;
export type L = { tracks: string[]; tag: string };
export type H = { tracks: string[]; plays: number[]; tag: string };
export type VK = "pay" | "empty" | "null";
export type Ev =
  | { t: "load" }
  | { t: "refetch" }
  | { t: "held" }
  | { t: "drain" }
  | { t: "resLib"; r: number; v: VK }
  | { t: "resHist"; r: number; v: VK }
  | { t: "patch"; dup: boolean }
  | { t: "clock"; dt: number };
export type Case = { sLib: VK; sHist: VK; ev: Ev[] };
export type Fail = { label: string; msg: string; at: number };

export function mulberry32(a: number) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CLOCKS = [1, 1_000, RETRY - 1, RETRY, RETRY + 1, 2 * RETRY];
const WEIGHTS: [Ev["t"], number][] = [
  ["load", 14],
  ["resLib", 12],
  ["resHist", 14],
  ["patch", 14],
  ["refetch", 5],
  ["held", 8],
  ["clock", 8],
  ["drain", 25],
];
const WSUM = WEIGHTS.reduce((n, [, w]) => n + w, 0);

export function genCase(rnd: () => number): Case {
  const vk = (pNull: number, pEmpty: number): VK => {
    const x = rnd();
    return x < pNull ? "null" : x < pNull + pEmpty ? "empty" : "pay";
  };
  const sLib = vk(0.4, 0.15);
  const sHist = vk(0.4, 0.15);
  const n = 3 + Math.floor(rnd() * 28);
  const ev: Ev[] = [];
  if (rnd() < 0.5) ev.push({ t: "load" });
  while (ev.length < n) {
    let x = rnd() * WSUM;
    let t: Ev["t"] = "drain";
    for (const [k, w] of WEIGHTS) {
      if (x < w) {
        t = k;
        break;
      }
      x -= w;
    }
    if (t === "resLib" || t === "resHist") ev.push({ t, r: rnd(), v: vk(0.28, 0.12) });
    else if (t === "patch") ev.push({ t, dup: rnd() < 0.15 });
    else if (t === "clock") ev.push({ t, dt: CLOCKS[Math.floor(rnd() * CLOCKS.length)] });
    else ev.push({ t } as Ev);
  }
  return { sLib, sHist, ev };
}

async function drain() {
  for (let i = 0; i < 200; i++) await Promise.resolve();
}

type Req = { id: number; half: "lib" | "hist"; p: Promise<unknown>; res: (v: unknown) => void; answered: boolean };

/** Runs one case against the real class and returns its trace. */
export async function runCase(c: Case) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const T: any[] = [];
  let now = 1_000;
  let tagN = 0;
  let playN = 1_000_000;
  const mkL = (k: VK): L | null =>
    k === "null" ? null : { tracks: k === "empty" ? [] : ["l" + ++tagN, "l" + ++tagN], tag: "L" + ++tagN };
  const mkH = (k: VK): H | null =>
    k === "null"
      ? null
      : k === "empty"
        ? { tracks: [], plays: [], tag: "H" + ++tagN }
        : { tracks: ["h" + ++tagN], plays: [++playN, ++playN], tag: "H" + ++tagN };
  const stored = { lib: mkL(c.sLib), hist: mkH(c.sHist) };
  const reqs: Req[] = [];
  let lastHistP: unknown = null;
  const mk = (half: "lib" | "hist") => {
    let res!: (v: unknown) => void;
    const p = new Promise((r) => (res = r));
    const q: Req = { id: reqs.length, half, p, res, answered: false };
    reqs.push(q);
    T.push({ k: "fetch", half, req: q.id });
    return q;
  };
  const pair = new SearchPair<L, H>({
    fetchLib: () => mk("lib").p as Promise<L | null>,
    fetchHist: () => {
      const q = mk("hist");
      lastHistP = q.p;
      return q.p as Promise<H | null>;
    },
    stored: () => stored,
    onStart: (b) => T.push({ k: "onStart", b }),
    onSettle: (s, h) => T.push({ k: "settle", s, h }),
    retryMs: RETRY,
    now: () => now,
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pr = pair as any;
  let gv = pr.histGen;
  Object.defineProperty(pr, "histGen", {
    configurable: true,
    get: () => gv,
    set: (x: number) => {
      T.push({ k: "gen", from: gv, to: x, histNull: pr.hist === null, histIsLastFetch: pr.hist === lastHistP });
      gv = x;
    },
  });
  let heldN = 0;
  let patchN = 0;
  const resolve = (q: Req, v: L | H | null) => {
    q.answered = true;
    T.push({ k: "act", a: "resolve", req: q.id, half: q.half, v });
    q.res(v);
  };
  const quiet = () => T.push({ k: "quiet", lib: pair.lib, hist: pair.hist });
  for (const e of c.ev) {
    switch (e.t) {
      case "load":
        T.push({ k: "act", a: "load" });
        pair.load();
        break;
      case "refetch":
        T.push({ k: "act", a: "refetch" });
        pair.refetchHistory();
        break;
      case "held": {
        const hid = ++heldN;
        T.push({ k: "act", a: "held", hid });
        void pair.held().then((v) => T.push({ k: "heldRet", hid, v }));
        break;
      }
      case "patch": {
        const pid = ++patchN;
        const newPlay = ++playN;
        const fn = (h: H): H | null => {
          const play = e.dup && h.plays.length ? h.plays[0] : newPlay;
          const ret = h.plays.includes(play) ? null : { ...h, plays: [play, ...h.plays] };
          T.push({ k: "patchFn", pid, arg: h, ret, play });
          return ret;
        };
        T.push({ k: "act", a: "patch", pid });
        void pair.patchHistory(fn).then((v) => T.push({ k: "patchRet", pid, v }));
        break;
      }
      case "resLib":
      case "resHist": {
        const half = e.t === "resLib" ? "lib" : "hist";
        const open = reqs.filter((q) => q.half === half && !q.answered);
        if (!open.length) break;
        const q = open[Math.floor(e.r * open.length)];
        resolve(q, half === "lib" ? mkL(e.v) : mkH(e.v));
        break;
      }
      case "clock":
        now += e.dt;
        T.push({ k: "act", a: "clock", now });
        break;
      case "drain":
        T.push({ k: "act", a: "drain" });
        await drain();
        quiet();
        break;
    }
  }
  T.push({ k: "act", a: "drain" });
  await drain();
  quiet();
  for (let round = 0; round < 6; round++) {
    const open = reqs.filter((q) => !q.answered);
    if (!open.length) break;
    for (const q of open) resolve(q, q.half === "lib" ? mkL("pay") : mkH("pay"));
    T.push({ k: "act", a: "drain" });
    await drain();
    quiet();
  }
  T.push({ k: "final" });
  return { T, stored };
}

/** The settle rule as home-recovery.ts:59-70 and :89-93 state it (not its code). */
export function refSettle(l: L | null, h: H | null, sL: L | null, sH: H | null) {
  const has = (x: { tracks: unknown[] } | null) => !!x && x.tracks.length > 0;
  const clearLib = l === null;
  const clearHist = h === null;
  const lib = l ?? sL;
  const hist = h ?? sH;
  const build = has(lib) || has(hist);
  return {
    status: has(l) || has(h) ? "memory" : build ? "idb" : "fallback",
    clearLib,
    clearHist,
    armRetry: clearLib || clearHist,
    build,
    playsKnown: hist !== null,
    lib,
    hist,
  };
}

export const newStats = () => ({
  cases: 0,
  events: 0,
  settles: 0,
  superseded: 0,
  appliedInFlight: 0,
  appliedAfterSettle: 0,
  patchCalledInFlightAppliedAfter: 0,
  patchRefetch: 0,
  nullPatches: 0,
  windowHeldLoads: 0,
  libRetries: 0,
  histRetries: 0,
  storedLibKept: 0,
  storedHistKept: 0,
  storedLibInPatch: 0,
  helds: 0,
  twoPatchesOverlap: 0,
  dhUnsetNoPatch: 0,
});

/** Replays a trace against the reference model. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function check(T: any[], stored: { lib: L | null; hist: H | null }, st = newStats()) {
  const fails: Fail[] = [];
  const F = (label: string, msg: string, at: number) => fails.push({ label, msg, at });
  const ans = new Map<number, unknown>();
  const A = (id: number) => (ans.has(id) ? ans.get(id) : undefined);
  type HistRef = { req: number; mem: H | null | undefined; versions: (H | null)[]; applied: number[]; byPatch: number[] };
  const m = {
    now: 1_000,
    retryAt: 0,
    lib: null as null | { req: number },
    hist: null as null | HistRef,
    live: null as null | { libReq: number; histReq: number; settled: boolean; superseded: boolean; patchesCalled: number[] },
    E: null as null | { onStart?: boolean; lib: boolean; hist: boolean; gen: boolean; started: boolean },
    failAt: { lib: null as null | number, hist: null as null | number },
    expectDrop: 0,
    asyncDrops: 0,
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const patches = new Map<number, any>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const helds = new Map<number, any>();
  const dh = { history: null as H | null };
  const supersede = () => {
    if (m.live && !m.live.settled && !m.live.superseded) {
      m.live.superseded = true;
      st.superseded++;
    }
  };
  const load = () => {
    if ((!m.lib || !m.hist) && m.now < m.retryAt) {
      st.windowHeldLoads++;
      return;
    }
    if (m.lib && m.hist) return;
    m.E = { onStart: !m.lib, lib: !m.lib, hist: !m.hist, gen: false, started: true };
  };
  const eDone = () => !!m.E && m.E.onStart === undefined && !m.E.lib && !m.E.hist && !m.E.gen;
  const closeE = (i: number) => {
    if (!m.E) return;
    if (!eDone()) F("R1", `expected start missing ${JSON.stringify(m.E)}`, i);
    else {
      if (m.live && !m.live.settled && !m.live.superseded) F("S1", "new pair while the live pair is in flight", i);
      if (m.lib && m.hist) m.live = { libReq: m.lib.req, histReq: m.hist.req, settled: false, superseded: false, patchesCalled: [] };
    }
    m.E = null;
  };
  const pendingWait = () => [...patches.values()].some((p) => p.state === "wait");
  for (let i = 0; i < T.length; i++) {
    const e = T[i];
    if (m.E && eDone()) closeE(i);
    if (m.E && !(e.k === "onStart" || e.k === "fetch" || e.k === "gen")) closeE(i);
    switch (e.k) {
      case "act":
        if (e.a === "clock") m.now = e.now;
        else if (e.a === "load") load();
        else if (e.a === "refetch") {
          m.expectDrop++;
        } else if (e.a === "held") {
          st.helds++;
          helds.set(e.hid, { at: i, req: m.hist?.req ?? null, done: false });
        } else if (e.a === "patch") {
          const open = [...patches.values()].filter((p) => p.state === "wait" || p.state === "fnDone").length;
          if (open) st.twoPatchesOverlap++;
          if (!m.hist) {
            patches.set(e.pid, { state: "sync-refetch", at: i });
            m.expectDrop++;
          } else {
            patches.set(e.pid, { state: "wait", at: i, reqAtCall: m.hist.req });
            if (m.live && !m.live.settled && !m.live.superseded) m.live.patchesCalled.push(e.pid);
          }
        } else if (e.a === "resolve") {
          ans.set(e.req, e.v);
          if (e.half === "hist" && m.hist && m.hist.req === e.req) {
            m.hist.mem = e.v;
            m.hist.versions.push(e.v);
          }
        }
        break;
      case "onStart":
        if (!m.E || m.E.onStart === undefined) F("R1", "unexpected onStart", i);
        else {
          if (e.b !== m.E.onStart) F("R1", `onStart(${e.b}) where the lib ref was ${m.E.onStart ? "missing" : "held"}`, i);
          m.E.onStart = undefined;
        }
        break;
      case "fetch": {
        const half = e.half as "lib" | "hist";
        if (!m.E || !m.E[half]) F("R1", `unexpected fetch of ${half} (now ${m.now}, retryAt ${m.retryAt})`, i);
        else if (m.E.onStart !== undefined) F("R1", "fetch before onStart", i);
        if (m.failAt[half] !== null) {
          if (m.now < (m.failAt[half] as number) + RETRY) F("R1", `failed ${half} refetched inside its window`, i);
          if (half === "lib") st.libRetries++;
          else st.histRetries++;
          m.failAt[half] = null;
        }
        if (half === "lib") m.lib = { req: e.req };
        else m.hist = { req: e.req, mem: undefined, versions: [], applied: [], byPatch: [] };
        if (m.E) {
          m.E[half] = false;
          if (half === "hist") m.E.gen = true;
        }
        break;
      }
      case "gen":
        if (e.to !== e.from + 1) F("G", `histGen ${e.from} -> ${e.to}`, i);
        if (e.histIsLastFetch && !e.histNull) {
          if (!m.E || !m.E.gen) F("G", "histGen bump for a fetch the model did not expect", i);
          else m.E.gen = false;
        } else if (e.histNull) {
          if (m.expectDrop > 0) m.expectDrop--;
          else if (pendingWait() && (!m.hist || m.hist.mem === null)) m.asyncDrops++;
          else F("G", "history half dropped with no refetch or failed patch base", i);
          m.hist = null;
          supersede();
          load();
        } else F("G", "histGen bumped with the history ref neither dropped nor fetched (a patch?)", i);
        break;
      case "settle": {
        st.settles++;
        const lv = m.live;
        const { s, h } = e;
        if (!lv) {
          F("S1", "settle with no pair", i);
          break;
        }
        if (lv.settled) F("S1", "pair settled twice", i);
        if (lv.superseded) F("S1", "superseded pair settled", i);
        const l = A(lv.libReq) as L | null | undefined;
        const hf = A(lv.histReq) as H | null | undefined;
        if (l === undefined || hf === undefined) F("S1", "settled before both halves answered", i);
        const cur = m.hist && m.hist.req === lv.histReq ? m.hist : null;
        const expH = hf === null ? null : cur ? cur.mem : undefined;
        if (h !== expH) F("P1", "h is not the history half as patched so far", i);
        if (h && cur && hf) {
          for (const p of cur.applied) {
            const n = h.plays.filter((x: number) => x === p).length;
            if (n !== 1) F("P1", `patch play ${p} appears ${n} times in h`, i);
          }
          if (h.plays.length !== hf.plays.length + cur.applied.length) F("P1", "h's play count is not fetched + patches", i);
        }
        for (const pid of lv.patchesCalled) {
          const pt = patches.get(pid);
          if (pt && pt.state === "wait") st.patchCalledInFlightAppliedAfter++;
        }
        const ref = refSettle((l ?? null) as L | null, h, stored.lib, stored.hist);
        for (const k of ["status", "clearLib", "clearHist", "armRetry", "build", "playsKnown", "hist"] as const)
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          if ((s as any)[k] !== (ref as any)[k]) F("S2", `settle field ${k}: ${String((s as any)[k])} vs model ${String((ref as any)[k])}`, i);
        if (s.lib !== ref.lib) F(l === null && stored.lib ? "ST" : "S2", "settle lib is not the network body or the stored copy", i);
        if (l === null && stored.lib && s.lib === stored.lib) st.storedLibKept++;
        if (h === null && stored.hist && s.hist === stored.hist) st.storedHistKept++;
        lv.settled = true;
        if (ref.clearLib) {
          m.lib = null;
          m.failAt.lib = m.now;
        }
        if (ref.clearHist) {
          m.hist = null;
          m.failAt.hist = m.now;
        }
        if (ref.armRetry) m.retryAt = m.now + RETRY;
        if (s.build && h) dh.history = h;
        break;
      }
      case "patchFn": {
        const pt = patches.get(e.pid);
        if (!pt || pt.state !== "wait") F("P2", `patch fn ran in state ${pt?.state}`, i);
        if (!m.hist || m.hist.mem == null) F("P2", "patch fn ran with no payload held", i);
        else if (e.arg !== m.hist.mem) F("P2", "patch fn did not get the newest payload", i);
        if (e.ret && m.hist) {
          const inFlight = !!m.live && m.live.histReq === m.hist.req && !m.live.settled && !m.live.superseded;
          if (inFlight) st.appliedInFlight++;
          else st.appliedAfterSettle++;
          m.hist.mem = e.ret;
          m.hist.versions.push(e.ret);
          m.hist.applied.push(e.play);
          m.hist.byPatch.push(e.pid);
        } else st.nullPatches++;
        if (pt) {
          pt.state = "fnDone";
          pt.ret = e.ret;
          pt.libReq = m.lib ? m.lib.req : null;
        }
        break;
      }
      case "patchRet": {
        const pt = patches.get(e.pid);
        const v = e.v;
        if (!pt) {
          F("P3", "answer for an unknown patch", i);
          break;
        }
        if (pt.state === "sync-refetch") {
          if (v !== "refetch") F("P3", "patch with no payload did not answer refetch", i);
          st.patchRefetch++;
        } else if (pt.state === "wait") {
          if (v !== "refetch") F("P3", "patch answered without running its fn", i);
          else if (m.asyncDrops > 0) m.asyncDrops--;
          else F("P3", "patch answered refetch with no drop", i);
          st.patchRefetch++;
        } else if (pt.state === "fnDone") {
          if (pt.ret === null) {
            if (v !== null) F("P3", "null patch did not answer null", i);
          } else if (!v || v === "refetch" || v.hist !== pt.ret) F("P3", "patch answer is not the fn's payload", i);
          else {
            const lv = pt.libReq === null ? null : A(pt.libReq);
            if (lv === undefined) F("P3", "patch answered before its library half", i);
            const expLib = (lv ?? null) ?? stored.lib;
            if (v.lib !== expLib) F(lv === null && stored.lib ? "ST" : "P3", "patch lib is not the network body or the stored copy", i);
            if (lv == null && stored.lib && v.lib === stored.lib) st.storedLibInPatch++;
            dh.history = v.hist;
          }
        } else F("P3", `patch answered twice (${pt.state})`, i);
        pt.state = "done";
        break;
      }
      case "heldRet": {
        const hd = helds.get(e.hid);
        hd.done = true;
        const cur = m.hist ? m.hist.mem : null;
        if (e.v !== cur && e.v !== null && m.hist && m.hist.versions.includes(e.v)) {
          // A newer version of the same request was in memory when the caller got this answer.
          // Strict: a patch applied after v was CALLED before this held() call, so it waited on
          // the request ahead of held() (FIFO on one promise) and patched memory before held resumed.
          const k = m.hist.versions.indexOf(e.v);
          const later = m.hist.byPatch.slice(Math.max(0, k - (m.hist.versions.length - m.hist.byPatch.length) + 1));
          // Same request at both calls: a patch that had to re-wait on a newer request (after a
          // refetch) registers behind held() and is not counted.
          const strict = later.some((pid) => patches.get(pid)?.at < hd.at && patches.get(pid)?.reqAtCall === hd.req);
          F(strict ? "H1s" : "H1c", `held() answered version ${k} of ${m.hist.versions.length} of the history request`, i);
        }
        break;
      }
      case "quiet": {
        if (m.E) closeE(i);
        if ((e.lib === null) !== (m.lib === null)) F("R2", `lib ref ${e.lib === null ? "null" : "held"}, model ${m.lib ? "held" : "null"}`, i);
        if ((e.hist === null) !== (m.hist === null)) F("R2", `hist ref ${e.hist === null ? "null" : "held"}, model ${m.hist ? "held" : "null"}`, i);
        const lv = m.live;
        if (lv && !lv.settled && !lv.superseded && A(lv.libReq) !== undefined && A(lv.histReq) !== undefined)
          F("S1", "live pair answered but never settled", i);
        if (m.asyncDrops !== 0) F("G", "a drop with no refetch answer", i);
        break;
      }
      case "final": {
        for (const [pid, pt] of patches) if (pt.state !== "done") F("P3", `patch ${pid} never answered (${pt.state})`, i);
        for (const [hid, hd] of helds) if (!hd.done) F("H1x", `held ${hid} never answered`, i);
        // Only a refresh's plays count here: a fallback settle (both halves empty) leaves den-home's
        // history unset by den-home.tsx:675's own early return, which is not the pair's promise.
        if (m.hist && m.hist.mem && dh.history !== m.hist.mem) {
          if (m.hist.applied.length) F("D1", "den-home's history state misses a refresh's patched payload", i);
          else st.dhUnsetNoPatch++;
        }
        break;
      }
    }
  }
  return { fails, stats: st };
}

export async function runAndCheck(c: Case, st = newStats()) {
  const { T, stored } = await runCase(c);
  st.cases++;
  st.events += c.ev.length;
  return { ...check(T, stored, st), T };
}

export async function shrink(c: Case, label: string): Promise<Case> {
  const fails = async (x: Case) => (await runAndCheck(x)).fails.some((f) => f.label === label);
  let cur = c;
  for (let progress = true; progress; ) {
    progress = false;
    for (let i = cur.ev.length - 1; i >= 0; i--) {
      const cand = { ...cur, ev: cur.ev.filter((_, j) => j !== i) };
      if (await fails(cand)) {
        cur = cand;
        progress = true;
      }
    }
    for (const k of ["sLib", "sHist"] as const) {
      if (cur[k] === "null") continue;
      const cand = { ...cur, [k]: "null" as VK };
      if (await fails(cand)) {
        cur = cand;
        progress = true;
      }
    }
  }
  return cur;
}
