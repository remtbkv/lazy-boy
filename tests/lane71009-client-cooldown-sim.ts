// Lane 71009 (findings 70972-1 and 70972-2): lane 70972's seeded fake-clock simulation of
// src/lib/spotify/client.ts's HttpClient, copied in so tests/lane71009-client-cooldown.test.ts can regenerate
// the sweep's failing cases by (seed, case index). Shared harness: PRNG, scenario generator, reference model
// (from the file's comments), scripted fetch, per-request sleep attribution, invariant checks, shrinker. The
// test file mocks @/lib/db (as tests/lane70180-*.test.ts does) and imports this. ZERO network: global fetch
// is a stub that answers from the scenario; it never calls the real fetch.
import { AsyncLocalStorage } from "node:async_hooks";
import { vi } from "vitest";
import type { TokenSource } from "@/lib/spotify/client";

// ---- constants the comments name (client.ts:10-34) ----
export const K = {
  MAX_RETRIES: 3,
  RL: { fast: 3, patient: 12 },
  CAP_S: { fast: 5, patient: 30 },
  FORBIDDEN_RETRIES: 1,
  HARD_BAN_S: 120,
  PERSIST_CAP_MS: 30 * 60 * 1000,
  PATIENT_MAX_MS: 2 * 60 * 1000,
  PAD_MS: 250, // the code's pad (client.ts:128, 193, 226); the comments are silent on it
};

// ---- PRNG ----
export function mulberry32(a: number) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function caseRng(seed: number, i: number) {
  return mulberry32((Math.imul(seed, 2654435761) ^ Math.imul(i + 1, 40503)) >>> 0);
}

// ---- scenario ----
export type Kind = "ok" | "429" | "403" | "err" | "net";
export type Step = { k: Kind; ra?: string | null; status?: number; delay: number };
export type Req = {
  id: number;
  patient: boolean;
  method: "GET" | "POST" | "PUT" | "DELETE";
  player: boolean;
  paged: number; // 0 = single call; else number of pages (GET only)
  pages: Step[][]; // failure steps before the 200, per page (single call: pages[0])
  start: number;
  token: { kind: "str" } | { kind: "owned" } | { kind: "getter"; delay: number };
  okDelay: number;
  okEmpty: boolean;
};
export type Scenario = { reqs: Req[] };

const RA_POOL: (string | null)[] = [
  null, "", "  ", "abc", "-5", "Infinity", "Wed, 21 Oct 2026 07:28:00 GMT", "1e3",
  "0", "0", "0.5", "1", "1", "2", "3", "5", "6", "10", "29", "30", "31", "60", "100",
  "118", "119", "119.9", "120", "120", "120.1", "121", "300", "3600", "86400",
];
const DELAYS = [0, 0, 0, 10, 50, 120, 300, 1000];
const TOKEN_DELAYS = [0, 20, 100, 400];
const STARTS = [0, 0, 50, 100, 250, 260, 500, 1000, 5000, 5250, 30000];

function pick<T>(r: () => number, xs: T[]): T {
  return xs[Math.floor(r() * xs.length)];
}

function genSteps(r: () => number): Step[] {
  const out: Step[] = [];
  while (r() < 0.6 && out.length < 6) {
    const x = r();
    const delay = pick(r, DELAYS);
    if (x < 0.42) out.push({ k: "429", ra: pick(r, RA_POOL), delay });
    else if (x < 0.64) out.push({ k: "403", delay });
    else if (x < 0.76) out.push({ k: "err", status: pick(r, [500, 502, 503, 404]), delay });
    else out.push({ k: "net", delay });
  }
  return out;
}

export function genReq(r: () => number, id: number, concurrent: boolean): Req {
  const patient = r() < 0.5;
  const mr = r();
  const method = mr < 0.55 ? "GET" : mr < 0.75 ? "POST" : mr < 0.9 ? "PUT" : "DELETE";
  const player = method !== "DELETE" && r() < 0.25;
  const paged = method === "GET" && !player && r() < 0.4 ? 1 + Math.floor(r() * 5) : 0;
  const nPages = paged || 1;
  const pages: Step[][] = [];
  for (let j = 0; j < nPages; j++) pages.push(genSteps(r));
  const tk = r();
  const token: Req["token"] =
    tk < 0.4 ? { kind: "str" } : tk < 0.6 ? { kind: "owned" } : { kind: "getter", delay: pick(r, TOKEN_DELAYS) };
  return {
    id,
    patient,
    method,
    player,
    paged,
    pages,
    start: concurrent ? (r() < 0.7 ? pick(r, STARTS) : Math.floor(r() * 8000)) : 0,
    token,
    okDelay: pick(r, DELAYS),
    okEmpty: method !== "GET" && r() < 0.5,
  };
}

export function genScenario(seed: number, i: number, concurrent: boolean): Scenario {
  const r = caseRng(seed, i);
  const n = concurrent ? 2 + Math.floor(r() * 5) : 1;
  const reqs: Req[] = [];
  for (let id = 0; id < n; id++) reqs.push(genReq(r, id, concurrent));
  return { reqs };
}

// ---- helpers on a request ----
export const reqPath = (q: Req) => (q.player ? `/me/player/r${q.id}` : `/r${q.id}/p0`);
const pageUrl = (q: Req, j: number) => `https://api.spotify.com/v1/r${q.id}/p${j}`;
const pageItems = (q: Req, j: number) => Array.from({ length: (q.id + j) % 4 }, (_, n) => `r${q.id}-p${j}-${n}`);
const okBody = (q: Req, j: number): string => {
  if (q.paged) {
    let total = 0;
    for (let p = 0; p < q.paged; p++) total += pageItems(q, p).length;
    return JSON.stringify({ items: pageItems(q, j), total, next: j + 1 < q.paged ? pageUrl(q, j + 1) : null });
  }
  return q.okEmpty ? "" : JSON.stringify({ v: q.id });
};
export const expectedValue = (q: Req): unknown => {
  if (q.paged) {
    const all: string[] = [];
    for (let p = 0; p < q.paged; p++) all.push(...pageItems(q, p));
    return all;
  }
  return q.okEmpty ? undefined : { v: q.id };
};
export function parseRA(h: string | null | undefined): number | null {
  if (h === null || h === undefined || h.trim() === "") return null;
  const n = Number(h);
  return Number.isFinite(n) && n >= 0 ? n : null;
}
const stepAt = (q: Req, page: number, attempt: number): Step =>
  q.pages[page]?.[attempt] ?? { k: "ok", delay: q.okDelay };

// ---- reference model (client.ts comments C2-C14, constants above) for ONE request alone ----
export type Outcome = { ok: true; value: unknown } | { ok: false; status?: number; name: string };
export type ModelTrace = { sends: { t: number; page: number; k: Kind }[]; outcome: Outcome; persists: number[] };

export function model(q: Req, cooldown0 = 0): ModelTrace {
  let now = q.start;
  let cd = cooldown0;
  const sends: ModelTrace["sends"] = [];
  const persists: number[] = [];
  const tokenDelay = q.token.kind === "getter" ? q.token.delay : 0;
  const path0 = reqPath(q);
  const capMs = (q.patient ? K.CAP_S.patient : K.CAP_S.fast) * 1000;
  const playerMutation = q.method !== "GET" && path0.startsWith("/me/player");
  const raw = (page: number): { status: number } | Outcome => {
    let attempt = 0, rl = 0, tr = 0, fb = 0;
    for (;;) {
      // C8: wait out a short window in capped slices; C1/C6: bail on a long one.
      for (;;) {
        const c = cd - now;
        if (c <= 0) break;
        if (!q.patient && c > capMs) return { ok: false, status: 429, name: "SpotifyError" };
        if (q.patient && c > K.PATIENT_MAX_MS) return { ok: false, status: 429, name: "SpotifyError" };
        now += Math.min(c, capMs) + K.PAD_MS;
      }
      now += tokenDelay;
      const s = stepAt(q, page, attempt++);
      sends.push({ t: now, page, k: s.k });
      now += s.delay;
      if (s.k === "net") {
        // C9: never re-send a POST or a player mutation; others up to MAX_RETRIES
        if (q.method !== "POST" && !playerMutation && tr < K.MAX_RETRIES) {
          tr++;
          now += tr * 500;
          continue;
        }
        return { ok: false, name: "TypeError" };
      }
      if (s.k === "429") {
        const ra = parseRA(s.ra); // C10
        const ask = Math.min((ra ?? 1) * 1000, K.PERSIST_CAP_MS); // C11
        cd = Math.max(cd, now + ask + K.PAD_MS);
        if ((ra ?? 0) > K.HARD_BAN_S) {
          // C4, C5, C12
          const until = now + Math.min((ra ?? 0) * 1000, K.PERSIST_CAP_MS);
          cd = Math.max(cd, until);
          persists.push(until);
          return { status: 429 };
        }
        const max = q.patient ? K.RL.patient : K.RL.fast;
        if (rl < max) {
          rl++;
          now += (Math.min(ra ?? 1, capMs / 1000) + 0.25) * 1000;
          continue;
        }
        return { status: 429 }; // C13
      }
      if (s.k === "403" && fb < K.FORBIDDEN_RETRIES) {
        fb++;
        now += 500; // D1
        continue;
      }
      return { status: s.k === "ok" ? 200 : s.k === "403" ? 403 : (s.status as number) };
    }
  };
  const toOutcome = (r: { status: number } | Outcome): Outcome | null => {
    if ("ok" in r) return r;
    if (r.status >= 200 && r.status < 300) return null;
    return { ok: false, status: r.status, name: "SpotifyError" };
  };
  const nPages = q.paged || 1;
  for (let j = 0; j < nPages; j++) {
    const o = toOutcome(raw(j));
    if (o) return { sends, outcome: o, persists };
  }
  return { sends, outcome: { ok: true, value: expectedValue(q) }, persists };
}

// ---- the simulation harness ----
export type SendRec = { id: number; page: number; t: number; cd: number; k: Kind; ra: number | null; url: string; method: string; respT: number };
export type SleepRec = { id: number; t: number; ms: number; line: number; cd: number };
export type ReqRes = { start: number; end: number; outcome: Outcome; msg?: string; cdAtEnd: number };
export type CaseRun = { t0: number; sends: SendRec[]; sleeps: SleepRec[]; persists: { id: number | undefined; t: number; ms: number }[]; res: Map<number, ReqRes>; fetchCalls: number; badUrls: string[] };

export const hooks = { persist: async (_ms: number) => {} };

type ClientMod = {
  HttpClient: new (token: TokenSource, patient?: boolean, source?: string, owner?: string | null) => {
    get<T>(p: string): Promise<T>;
    post<T>(p: string, b?: unknown): Promise<T>;
    put<T>(p: string, b?: unknown): Promise<T>;
    delete<T>(p: string, b?: unknown): Promise<T>;
    getAll<T>(p: string): Promise<T[]>;
  };
  spotifyCooldownMs: () => number;
};

const als = new AsyncLocalStorage<{ id: number }>();
let stubTiming = false;
function stubWait(ms: number): Promise<void> {
  stubTiming = true;
  try {
    return new Promise((r) => setTimeout(r, ms));
  } finally {
    stubTiming = false;
  }
}

let clock = Date.UTC(2026, 11, 15, 0, 0, 0);

/** Moves the one fake clock 6 h on and sets it: past any cooldown (max 30 min + pad) an earlier case left. Every
 *  case that shares client.ts's module-scoped cooldown calls it (runCase and the test file's fixed cases), so the
 *  cases pass in any order (lane 71036, finding 71010-1). */
export function nextCaseClock(): number {
  clock += 6 * 60 * 60 * 1000;
  vi.setSystemTime(clock);
  return clock;
}

export async function runCase(sc: Scenario, mod: ClientMod): Promise<CaseRun> {
  const t0 = nextCaseClock();
  const run: CaseRun = { t0, sends: [], sleeps: [], persists: [], res: new Map(), fetchCalls: 0, badUrls: [] };
  const byId = new Map(sc.reqs.map((q) => [q.id, q]));
  const attempts = new Map<string, number>();

  // sleep attribution: every setTimeout the client makes inside a request's async context
  const fakeST = globalThis.setTimeout;
  const wrapped = ((fn: () => void, ms?: number, ...a: unknown[]) => {
    if (!stubTiming) {
      const s = als.getStore();
      if (s) {
        const st = new Error().stack ?? "";
        const m = st.match(/client\.ts:(\d+)/g);
        const lines = (m ?? []).map((x) => Number(x.split(":")[1]));
        const line = lines.find((l) => l > 100) ?? lines[0] ?? -1;
        run.sleeps.push({ id: s.id, t: Date.now() - t0, ms: ms ?? 0, line, cd: mod.spotifyCooldownMs() });
      }
    }
    return (fakeST as (...x: unknown[]) => unknown)(fn, ms, ...a);
  }) as unknown as typeof setTimeout;
  globalThis.setTimeout = wrapped;

  hooks.persist = async (ms: number) => {
    run.persists.push({ id: als.getStore()?.id, t: Date.now() - t0, ms: ms - t0 });
  };

  vi.stubGlobal("fetch", async (url: unknown, init: { method?: string } | undefined) => {
    run.fetchCalls++;
    const u = String(url);
    if (!u.startsWith("https://api.spotify.com/v1/")) run.badUrls.push(u);
    const p = new URL(u).pathname.replace(/^\/v1/, "");
    const id = Number(/r(\d+)/.exec(p)?.[1]);
    const page = Number(/\/p(\d+)/.exec(p)?.[1] ?? 0);
    const q = byId.get(id);
    if (!q) {
      run.badUrls.push(u);
      return new Response("unscripted", { status: 599 });
    }
    const key = `${id}:${page}`;
    const n = attempts.get(key) ?? 0;
    attempts.set(key, n + 1);
    const s = stepAt(q, page, n);
    const rec: SendRec = {
      id, page, t: Date.now() - t0, cd: mod.spotifyCooldownMs(), k: s.k,
      ra: s.k === "429" ? parseRA(s.ra) : null, url: u, method: init?.method ?? "GET", respT: -1,
    };
    run.sends.push(rec);
    if (s.delay) await stubWait(s.delay);
    rec.respT = Date.now() - t0;
    if (s.k === "net") throw new TypeError("fetch failed");
    if (s.k === "429") {
      const headers: Record<string, string> = {};
      if (s.ra !== null && s.ra !== undefined) headers["Retry-After"] = s.ra;
      return new Response("rate limited", { status: 429, headers });
    }
    if (s.k === "403") return new Response("forbidden", { status: 403 });
    if (s.k === "err") return new Response("server says no", { status: s.status });
    return new Response(okBody(q, page), { status: 200 });
  });

  const promises = sc.reqs.map((q) =>
    stubWait(q.start).then(() =>
      als.run({ id: q.id }, async () => {
        const token =
          q.token.kind === "str"
            ? "tok"
            : q.token.kind === "owned"
              ? { uid: "u", accessToken: "tok" }
              : async () => {
                  await stubWait((q.token as { delay: number }).delay);
                  return "tok";
                };
        const c = new mod.HttpClient(token, q.patient, "sim70972");
        const start = Date.now() - t0;
        const path = reqPath(q);
        let outcome: Outcome;
        let msg: string | undefined;
        try {
          const v =
            q.paged
              ? await c.getAll(path)
              : q.method === "GET"
                ? await c.get(path)
                : q.method === "POST"
                  ? await c.post(path, { x: 1 })
                  : q.method === "PUT"
                    ? await c.put(path, { x: 1 })
                    : await c.delete(path);
          outcome = { ok: true, value: v };
        } catch (e) {
          const err = e as { name: string; status?: number; message?: string };
          outcome = { ok: false, name: err.name, status: err.status };
          msg = err.message;
        }
        run.res.set(q.id, { start, end: Date.now() - t0, outcome, msg, cdAtEnd: mod.spotifyCooldownMs() });
      }),
    ),
  );
  let settled = false;
  void Promise.allSettled(promises).then(() => (settled = true));
  let guard = 0;
  try {
    while (!settled) {
      if (++guard > 200000) throw new Error("drive guard");
      if (vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
      else await vi.advanceTimersByTimeAsync(0);
    }
  } finally {
    globalThis.setTimeout = fakeST;
    vi.unstubAllGlobals();
  }
  return run;
}

// ---- properties ----
export type Violation = { prop: string; id: number; detail: string };
export const PROPS = ["P1", "P1str", "P2", "P3a", "P3b", "P3c", "P4", "P5", "P6", "P7", "P8", "P9", "P10"] as const;

const close = (a: number, b: number) => Math.abs(a - b) <= 5;

export function check(sc: Scenario, run: CaseRun, isolated: boolean, applicable: Record<string, number>): Violation[] {
  const v: Violation[] = [];
  const bump = (p: string) => (applicable[p] = (applicable[p] ?? 0) + 1);
  // P8: every fetch reached the stub, at api.spotify.com/v1, and the stub never fell through
  bump("P8");
  if (run.badUrls.length || run.fetchCalls !== run.sends.length)
    v.push({ prop: "P8", id: -1, detail: `bad urls ${run.badUrls.join(",")} calls ${run.fetchCalls} sends ${run.sends.length}` });
  for (const pz of run.persists) {
    bump("P5");
    if (pz.ms - pz.t > K.PERSIST_CAP_MS) v.push({ prop: "P5", id: pz.id ?? -1, detail: `persisted ${pz.ms - pz.t} ms ahead > cap` });
  }
  for (const q of sc.reqs) {
    const r = run.res.get(q.id);
    if (!r) {
      v.push({ prop: "P8", id: q.id, detail: "request never settled" });
      continue;
    }
    const sends = run.sends.filter((s) => s.id === q.id);
    const sleeps = run.sleeps.filter((s) => s.id === q.id);
    // P1: no request is sent while the shared cooldown runs (C7, C8)
    bump("P1");
    for (const s of sends) if (s.cd > 0) v.push({ prop: "P1", id: q.id, detail: `sent at ${s.t} with ${s.cd} ms of cooldown left` });
    // P1str (diagnostic): the same, restricted to requests whose token is a plain value (no awaited getter)
    if (q.token.kind !== "getter") {
      bump("P1str");
      for (const s of sends) if (s.cd > 0) v.push({ prop: "P1str", id: q.id, detail: `sent at ${s.t} with ${s.cd} ms left, ${q.token.kind} token` });
    }
    if (!q.patient) {
      // P2: interactive: no single wait over the 5 s cap (+pad), never minutes in total (C1, C2)
      bump("P2");
      for (const s of sleeps) if (s.ms > K.CAP_S.fast * 1000 + K.PAD_MS) v.push({ prop: "P2", id: q.id, detail: `fast sleep ${s.ms} ms (line ${s.line})` });
      if (r.end - r.start >= 60000) v.push({ prop: "P2", id: q.id, detail: `fast call took ${r.end - r.start} ms` });
      // P10: C7 "other requests check it first and ... fail fast (interactive)": an interactive request that meets
      // a window it did not set fails instead of sleeping. A pre-check sleep (line 128) before the request's first
      // send, or after a non-429 answer, is a wait on someone else's window.
      let lastK: Kind | null = null;
      let si = 0;
      for (const sl of sleeps) {
        while (si < sends.length && sends[si].respT <= sl.t && sends[si].t <= sl.t) lastK = sends[si++].k;
        if (sl.line === 128 && lastK !== "429") {
          bump("P10");
          v.push({ prop: "P10", id: q.id, detail: `fast pre-check sleep ${sl.ms} ms at ${sl.t} on a window it did not set (cd ${sl.cd})` });
          break;
        }
      }
    } else {
      // P3a: patient single waits bounded by the 30 s cap (+pad) (C2)
      bump("P3a");
      for (const s of sleeps) if (s.ms > K.CAP_S.patient * 1000 + K.PAD_MS) v.push({ prop: "P3a", id: q.id, detail: `patient sleep ${s.ms} ms` });
      // P3b: a patient bail on the pre-check happens only for a window longer than a 2-min throttle (C6, C8 "≤2 min")
      if (r.msg?.includes("long cooldown")) {
        bump("P3b");
        // wrong only when every 429 answered so far asked for <= HARD_BAN_S (a short throttle)
        const longAsk = run.sends.some((s) => s.k === "429" && (s.ra ?? 0) > K.HARD_BAN_S && s.respT <= r.end);
        if (!longAsk)
          v.push({ prop: "P3b", id: q.id, detail: `patient bailed with ${r.cdAtEnd} ms left, no ask over ${K.HARD_BAN_S}s served` });
      }
      // P3c: a patient caller never sleeps on the cooldown for more than PATIENT_MAX in one stretch (C6)
      bump("P3c");
      let stretch = 0;
      let lastSendCount = 0;
      for (const sl of sleeps) {
        const sentBefore = sends.filter((s) => s.t <= sl.t).length;
        if (sentBefore !== lastSendCount) {
          stretch = 0;
          lastSendCount = sentBefore;
        }
        if (sl.line === 128) {
          stretch += sl.ms;
          if (stretch > K.PATIENT_MAX_MS + K.PAD_MS * 4) {
            v.push({ prop: "P3c", id: q.id, detail: `patient pre-check stretch ${stretch} ms` });
            break;
          }
        }
      }
    }
    // P4: a 403 is sent at most twice per call (each page of getAll is its own call), and the second
    // one is that call's answer (C3, C14, D1)
    for (let j = 0; j < (q.paged || 1); j++) {
      const ps = sends.filter((s) => s.page === j);
      const f403 = ps.filter((s) => s.k === "403");
      if (!f403.length) continue;
      bump("P4");
      const secondIsAnswer = f403.length < 2 || (sends[sends.length - 1] === f403[1] && r.outcome.ok === false && r.outcome.status === 403);
      if (f403.length > 2 || !secondIsAnswer)
        v.push({ prop: "P4", id: q.id, detail: `page ${j}: ${f403.length} 403s; outcome ${JSON.stringify(r.outcome)}` });
    }
    // P5: a long ban stops at once, answers 429, and persists min(ask, cap) (C4, C5, C12)
    const ban = sends.find((s) => s.k === "429" && (s.ra ?? 0) > K.HARD_BAN_S);
    if (ban) {
      bump("P5");
      const last = sends[sends.length - 1];
      const pz = run.persists.find((p) => p.id === q.id);
      const want = ban.respT + Math.min((ban.ra as number) * 1000, K.PERSIST_CAP_MS);
      if (last !== ban) v.push({ prop: "P5", id: q.id, detail: `sent ${sends.length - sends.indexOf(ban) - 1} more after a ${ban.ra}s ban` });
      if (r.outcome.ok || r.outcome.status !== 429) v.push({ prop: "P5", id: q.id, detail: `ban outcome ${JSON.stringify(r.outcome)}` });
      if (!pz || !close(pz.ms, want)) v.push({ prop: "P5", id: q.id, detail: `persist ${JSON.stringify(pz)} want ${want}` });
    }
    if (r.cdAtEnd > K.PERSIST_CAP_MS + K.PAD_MS) v.push({ prop: "P5", id: q.id, detail: `in-memory cooldown ${r.cdAtEnd} ms > cap+pad` });
    // P6: pagination returns every page once and in order (C15)
    if (q.paged) {
      bump("P6");
      const okPages = sends.filter((s) => s.k === "ok").map((s) => s.page);
      if (okPages.some((p, i) => p !== i)) v.push({ prop: "P6", id: q.id, detail: `ok pages ${okPages}` });
      if (r.outcome.ok && JSON.stringify(r.outcome.value) !== JSON.stringify(expectedValue(q)))
        v.push({ prop: "P6", id: q.id, detail: `value ${JSON.stringify(r.outcome.value)}` });
      if (r.outcome.ok && okPages.length !== q.paged) v.push({ prop: "P6", id: q.id, detail: `ok with ${okPages.length}/${q.paged} pages` });
    }
    // P7: retry budgets (C2, C9, D1), counted per page call
    bump("P7");
    const nPages = q.paged || 1;
    for (let j = 0; j < nPages; j++) {
      const ps = sends.filter((s) => s.page === j);
      const n429 = ps.filter((s) => s.k === "429").length;
      const nNet = ps.filter((s) => s.k === "net").length;
      const noResend = q.method === "POST" || (q.method !== "GET" && q.player);
      if (n429 > (q.patient ? K.RL.patient : K.RL.fast) + 1) v.push({ prop: "P7", id: q.id, detail: `${n429} 429 sends on page ${j}` });
      if (nNet > (noResend ? 1 : K.MAX_RETRIES + 1)) v.push({ prop: "P7", id: q.id, detail: `${nNet} network-error sends on page ${j}` });
    }
    // P9: one request alone matches the reference model exactly (send times, kinds, outcome, persist)
    if (isolated) {
      bump("P9");
      const m = model(q);
      const got = sends.map((s) => ({ t: s.t, page: s.page, k: s.k }));
      const same =
        got.length === m.sends.length &&
        got.every((g, i) => g.page === m.sends[i].page && g.k === m.sends[i].k && close(g.t, m.sends[i].t)) &&
        JSON.stringify(normOutcome(r.outcome)) === JSON.stringify(normOutcome(m.outcome)) &&
        run.persists.length === m.persists.length &&
        run.persists.every((p, i) => close(p.ms, m.persists[i]));
      if (!same)
        v.push({
          prop: "P9",
          id: q.id,
          detail: `code ${JSON.stringify({ got, o: r.outcome, p: run.persists.map((p) => p.ms) })} model ${JSON.stringify({ s: m.sends, o: m.outcome, p: m.persists })}`,
        });
    }
  }
  return v;
}
const normOutcome = (o: Outcome) => (o.ok ? { ok: true, value: o.value ?? null } : { ok: false, status: o.status ?? null, name: o.name });

// ---- shrinker: smallest scenario that still violates `prop` ----
export async function shrink(sc: Scenario, prop: string, isolated: boolean, mod: ClientMod): Promise<Scenario> {
  const fails = async (s: Scenario) => {
    const run = await runCase(s, mod);
    return check(s, run, isolated, {}).some((x) => x.prop === prop);
  };
  let cur: Scenario = JSON.parse(JSON.stringify(sc));
  for (let round = 0; round < 30; round++) {
    let improved = false;
    const cands: Scenario[] = [];
    if (cur.reqs.length > 1) for (let i = 0; i < cur.reqs.length; i++) cands.push({ reqs: cur.reqs.filter((_, j) => j !== i) });
    cur.reqs.forEach((q, qi) => {
      const mk = (f: (x: Req) => void) => {
        const c: Scenario = JSON.parse(JSON.stringify(cur));
        f(c.reqs[qi]);
        cands.push(c);
      };
      if (q.paged > 1) mk((x) => { x.paged--; x.pages.pop(); });
      q.pages.forEach((pg, pi) => pg.forEach((st, si) => {
        mk((x) => x.pages[pi].splice(si, 1));
        if (st.delay) mk((x) => (x.pages[pi][si].delay = 0));
      }));
      if (q.start) mk((x) => (x.start = 0));
      if (q.okDelay) mk((x) => (x.okDelay = 0));
      if (q.token.kind !== "str") mk((x) => (x.token = { kind: "str" }));
      if (q.token.kind === "getter" && q.token.delay > 20) mk((x) => (x.token = { kind: "getter", delay: 20 }));
      if (q.player) mk((x) => (x.player = false));
      if (q.method !== "GET") mk((x) => { x.method = "GET"; x.okEmpty = false; });
    });
    for (const c of cands) {
      if (await fails(c)) {
        cur = c;
        improved = true;
        break;
      }
    }
    if (!improved) break;
  }
  return cur;
}
