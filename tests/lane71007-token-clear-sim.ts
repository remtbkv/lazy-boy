// Lane 71007, findings 70967-1 and 70967-2: lane 70967's seeded concurrency simulation of
// src/lib/token-core.ts's createTokenCore, copied in so tests/lane71007-token-clear.test.ts can
// replay the two shrunk cases. Real token core over an in-memory TokenStore that implements the
// interface's compare-and-set (TokenStore.set, as db.ts's setSpotifyTokens does) and its clear,
// bare or conditional on the refresh token and a freshness bound (TokenStore.clear), and a
// scripted token endpoint (global fetch stub). Every store operation and every endpoint answer
// waits on a gate; a seeded scheduler releases gates in random order and advances a fake clock,
// so the interleaving of promise resolution is the seed's. Nothing reaches the network.
import { vi } from "vitest";
import { createTokenCore, isFresh, RefreshError, type TokenStore, type UserTokens } from "@/lib/token-core";
import type { SpotifyTokens } from "@/lib/db";
import type { Uid } from "@/lib/identity";

export function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type Answer =
  | "okRot" | "okSame" | "grant" | "bad400" | "ra0" | "ra1" | "ra30" | "ra7200" | "raNone" | "raJunk"
  | "s503" | "s500ra30" | "nonJson" | "missing" | "hang";
export type RowInit = "none" | "expired" | "fresh" | "soon";
export type OpKind = "get" | "jwt" | "jwtCookie" | "logout" | "signin" | "cross";
export type Op = { at: number; inst: number; uid: number; kind: OpKind; cookie?: "newer" | "older" };
export type Case = { uids: number; insts: number; rows: RowInit[]; ops: Op[]; answers: Answer[]; sched: number };

export const T0 = Date.UTC(2026, 11, 15, 12, 0, 0);
export const UIDS = ["uidaaaaaaaaa", "uidbbbbbbbbb", "uidccccccccc"] as unknown as Uid[];
const TAGS = ["a", "b", "c"];
const tagOfUid = (uid: string) => TAGS[UIDS.indexOf(uid as Uid)];
// Every token string is `<kind>:<owner tag>:<n>`; kind at/rt = minted by the endpoint, si = a
// sign-in, ck = a cookie grant, x = a token minted for the cross-owner check.
export const tagOf = (s: string) => s.split(":")[1];
const HOLDS: Partial<Record<Answer, number>> = { ra1: 1, ra30: 30, ra7200: 7200, s500ra30: 30 };
const CAP_MS = 30 * 60 * 1000;

const pick = <T,>(rng: () => number, w: [T, number][]): T => {
  const tot = w.reduce((s, [, x]) => s + x, 0);
  let r = rng() * tot;
  for (const [v, x] of w) if ((r -= x) < 0) return v;
  return w[w.length - 1][0];
};

export function genCase(seed: number, index: number): Case {
  const rng = mulberry32((seed ^ Math.imul(index + 1, 0x9e3779b1)) >>> 0);
  const uids = rng() < 0.5 ? 2 : 3;
  const insts = rng() < 0.6 ? 1 : 2;
  const rows: RowInit[] = [];
  for (let u = 0; u < uids; u++)
    rows.push(pick<RowInit>(rng, [["none", 0.12], ["expired", 0.58], ["fresh", 0.15], ["soon", 0.15]]));
  const nOps = 2 + Math.floor(rng() * 7);
  const ops: Op[] = [];
  for (let i = 0; i < nOps; i++) {
    const kind = pick<OpKind>(rng, [["get", 0.35], ["jwt", 0.2], ["jwtCookie", 0.12], ["logout", 0.12], ["signin", 0.13], ["cross", 0.08]]);
    const op: Op = {
      at: pick(rng, [[0, 0.45], [5, 0.1], [300, 0.1], [700, 0.08], [2000, 0.08], [16000, 0.07], [31000, 0.06], [45000, 0.06]]),
      inst: Math.floor(rng() * insts),
      uid: rng() < 0.5 ? 0 : Math.floor(rng() * uids),
      kind,
    };
    if (kind === "jwtCookie") op.cookie = rng() < 0.6 ? "newer" : "older";
    ops.push(op);
  }
  const nAns = 1 + Math.floor(rng() * 6);
  const answers: Answer[] = [];
  for (let i = 0; i < nAns; i++)
    answers.push(pick<Answer>(rng, [
      ["okRot", 0.25], ["okSame", 0.1], ["grant", 0.12], ["bad400", 0.04], ["ra0", 0.04], ["ra1", 0.05], ["ra30", 0.06],
      ["ra7200", 0.04], ["raNone", 0.04], ["raJunk", 0.02], ["s503", 0.08], ["s500ra30", 0.04], ["nonJson", 0.04],
      ["missing", 0.03], ["hang", 0.05],
    ]));
  return { uids, insts, rows, ops, answers, sched: Math.floor(rng() * 2 ** 32) };
}

export type Outcome =
  | { k: "token"; t: UserTokens }
  | { k: "null" }
  | { k: "signedOut" }
  | { k: "done" }
  | { k: "crossRefused"; msg: string }
  | { k: "crossAccepted" }
  | { k: "err"; refreshError: boolean; terminal?: boolean; msg: string; retryAfterMs?: number };

export type Ev =
  | { e: "set"; seq: number; time: number; uid: string; from: string | null | undefined; applied: boolean; before: SpotifyTokens | null; tok: SpotifyTokens }
  | { e: "get"; seq: number; time: number; uid: string; row: SpotifyTokens | null }
  | { e: "clear"; seq: number; time: number; uid: string; before: SpotifyTokens | null }
  | { e: "logout"; seq: number; time: number; uid: string; before: SpotifyTokens | null }
  | { e: "fetchStart"; seq: number; time: number; uid: string; rt: string }
  | { e: "fetchEnd"; seq: number; time: number; uid: string; rt: string; answer: Answer | "deadGrant"; holdMs?: number }
  | { e: "opStart"; seq: number; time: number; op: number }
  | { e: "opEnd"; seq: number; time: number; op: number; out: Outcome };

export type Run = { c: Case; evs: Ev[]; stuck: boolean; preTagViolations: string[]; initial: Map<string, SpotifyTokens> };

const flush = () => new Promise<void>((r) => setImmediate(r));

export async function runCase(c: Case): Promise<Run> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: T0 });
  const rng = mulberry32(c.sched);
  const evs: Ev[] = [];
  let seq = 0;
  const now = () => Date.now();
  const nowS = () => Math.floor(Date.now() / 1000);
  const gates: (() => void)[] = [];
  const gate = () => new Promise<void>((r) => gates.push(r));
  const preTagViolations: string[] = [];

  // Spotify's side: which refresh tokens it would still accept, per owner tag.
  const valid = new Map<string, Set<string>>();
  let mint = 1;
  const rows = new Map<string, SpotifyTokens>();
  for (let u = 0; u < c.uids; u++) {
    const tg = TAGS[u];
    valid.set(tg, new Set([`rt:${tg}:0`]));
    const r = c.rows[u];
    if (r === "none") continue;
    const exp = r === "expired" ? 1_000 : r === "fresh" ? nowS() + 3600 : nowS() + 90;
    rows.set(UIDS[u], { accessToken: `at:${tg}:0`, refreshToken: `rt:${tg}:0`, expiresAt: exp });
  }
  const initial = new Map([...rows].map(([k, v]) => [k, { ...v }]));

  const locks = new Map<string, { owner: string; until: number }>();
  let lockN = 0;
  const store: TokenStore = {
    async get(uid) {
      await gate();
      const r = rows.get(uid);
      evs.push({ e: "get", seq: seq++, time: now(), uid, row: r ? { ...r } : null });
      return r ? { ...r } : null;
    },
    async set(uid, t, from) {
      const tok = { accessToken: t.accessToken, refreshToken: t.refreshToken, expiresAt: t.expiresAt };
      if (tagOf(tok.accessToken) !== tagOfUid(uid) || tagOf(tok.refreshToken) !== tagOfUid(uid))
        preTagViolations.push(`store.set(${uid}) carried ${tok.accessToken}/${tok.refreshToken}`);
      await gate();
      const before = rows.get(uid) ?? null;
      const applied = from === undefined ? true : from === null ? !before : !!before && before.refreshToken === from;
      if (applied) rows.set(uid, tok);
      evs.push({ e: "set", seq: seq++, time: now(), uid, from, applied, before: before && { ...before }, tok });
    },
    // clear(uid) alone is a bare delete. With the refresh token the clear failed with and a
    // freshness bound, the delete is conditional, as db.ts's clearSpotifyTokens (70967-1).
    async clear(uid, ...cond: unknown[]) {
      await gate();
      const before = rows.get(uid) ?? null;
      const [ifRt, freshAfterS] = cond as [string | undefined, number | undefined];
      if (ifRt !== undefined && (!before || before.refreshToken !== ifRt || before.expiresAt > freshAfterS!)) return;
      rows.delete(uid);
      evs.push({ e: "clear", seq: seq++, time: now(), uid, before: before && { ...before } });
    },
    async lock(uid, ttlMs) {
      await gate();
      const l = locks.get(uid);
      if (l && l.until > now()) return null;
      const owner = `lock${lockN++}`;
      locks.set(uid, { owner, until: now() + ttlMs });
      return owner;
    },
    async unlock(uid, owner) {
      await gate();
      if (locks.get(uid)?.owner === owner) locks.delete(uid);
    },
  };

  let ansIdx = 0;
  vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const rt = new URLSearchParams(String(init?.body ?? "")).get("refresh_token") ?? "";
    const tg = tagOf(rt);
    const uid = UIDS[TAGS.indexOf(tg)] as string;
    evs.push({ e: "fetchStart", seq: seq++, time: now(), uid, rt });
    await gate();
    const live = valid.get(tg)?.has(rt) ?? false;
    const answer: Answer | "deadGrant" = live ? (c.answers[ansIdx++] ?? "okRot") : "deadGrant";
    const end = (holdMs?: number) => evs.push({ e: "fetchEnd", seq: seq++, time: now(), uid, rt, answer, holdMs });
    const n = mint++;
    const H = HOLDS[answer as Answer];
    switch (answer) {
      case "okRot": {
        valid.get(tg)!.delete(rt);
        valid.get(tg)!.add(`rt:${tg}:${n}`);
        end();
        return Response.json({ access_token: `at:${tg}:${n}`, refresh_token: `rt:${tg}:${n}`, expires_in: 3600 });
      }
      case "okSame":
        end();
        return Response.json({ access_token: `at:${tg}:${n}`, expires_in: 3600 });
      case "grant":
        valid.get(tg)!.delete(rt);
        end();
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      case "deadGrant":
        end();
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      case "bad400":
        end();
        return Response.json({ error: "invalid_request" }, { status: 400 });
      case "ra0":
        end();
        return new Response("{}", { status: 429, headers: { "Retry-After": "0" } });
      case "ra1":
      case "ra30":
      case "ra7200":
        end(Math.min(H! * 1000, CAP_MS));
        return new Response("{}", { status: 429, headers: { "Retry-After": String(H) } });
      case "raNone":
        end();
        return new Response("{}", { status: 429 });
      case "raJunk":
        end();
        return new Response("{}", { status: 429, headers: { "Retry-After": "soon" } });
      case "s503":
        end();
        return new Response("{}", { status: 503 });
      case "s500ra30":
        end(Math.min(H! * 1000, CAP_MS));
        return new Response("{}", { status: 500, headers: { "Retry-After": "30" } });
      case "nonJson":
        end();
        return new Response("<html>gateway</html>", { status: 200, headers: { "content-type": "text/html" } });
      case "missing":
        end();
        return Response.json({ access_token: `at:${tg}:${n}` });
      case "hang":
        // A hang past the 3 s timeout: AbortSignal.timeout runs on a real timer, so the stub
        // stands in for it on the fake clock, rejecting as the aborted fetch would.
        await new Promise((r) => setTimeout(r, 3000));
        end();
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    }
  });
  process.env.SPOTIFY_CLIENT_ID = "cid";
  process.env.SPOTIFY_CLIENT_SECRET = "csecret";

  const cores = Array.from({ length: c.insts }, () => createTokenCore(store));

  // The jwt callback's later-request path (src/lib/auth.ts:254-336), on the core, with the
  // request box replaced by direct reads. auth.ts cannot load here (it imports next-auth).
  async function jwtLike(core: ReturnType<typeof createTokenCore>, uid: Uid, op: Op): Promise<Outcome> {
    let stored = await core.getStored(uid);
    if (op.kind === "jwtCookie") {
      const tg = tagOfUid(uid);
      const n = mint++;
      const ck = { accessToken: `ck-at:${tg}:${n}`, refreshToken: `ck-rt:${tg}:${n}`, expiresAt: op.cookie === "newer" ? nowS() + 3700 : 500 };
      valid.get(tg)!.add(ck.refreshToken);
      if (!stored || ck.expiresAt > stored.expiresAt) {
        const readRt = stored?.refreshToken;
        stored = { uid, ...ck };
        try {
          await core.setRefreshedTokens(uid, stored, readRt ?? null);
          stored = await core.getStored(uid);
        } catch {
          /* keep the cookie's grant */
        }
      }
    }
    if (!stored) return { k: "signedOut" };
    if (isFresh(stored)) return { k: "token", t: stored };
    try {
      return { k: "token", t: await core.refreshShared(uid, stored.refreshToken) };
    } catch (e) {
      if (e instanceof RefreshError && e.terminal) {
        // auth.ts's jwt callback: clears against the refresh token the failed call sent (70967-2).
        // Read through a cast so the file also compiles where RefreshError lacks the field.
        await core.clearTokensIfStale(uid, (e as { attemptedRefreshToken?: string }).attemptedRefreshToken ?? stored.refreshToken);
        const after = await core.getStored(uid);
        return after ? { k: "token", t: after } : { k: "signedOut" };
      }
      throw e;
    }
  }

  async function runOp(i: number): Promise<Outcome> {
    const op = c.ops[i];
    const uid = UIDS[op.uid];
    const core = cores[op.inst];
    const tg = TAGS[op.uid];
    switch (op.kind) {
      case "get": {
        const t = await core.getValidAccessToken(uid);
        return t ? { k: "token", t } : { k: "null" };
      }
      case "jwt":
      case "jwtCookie":
        return jwtLike(core, uid, op);
      case "logout": {
        await gate();
        const before = rows.get(uid) ?? null;
        rows.delete(uid);
        evs.push({ e: "logout", seq: seq++, time: now(), uid, before: before && { ...before } });
        return { k: "done" };
      }
      case "signin": {
        const n = mint++;
        valid.get(tg)!.add(`si-rt:${tg}:${n}`);
        await core.setTokens(uid, { uid, accessToken: `si-at:${tg}:${n}`, refreshToken: `si-rt:${tg}:${n}`, expiresAt: nowS() + 3600 });
        return { k: "done" };
      }
      case "cross": {
        const other = (op.uid + 1) % c.uids;
        const n = mint++;
        try {
          await core.setTokens(uid, { uid: UIDS[other], accessToken: `x-at:${TAGS[other]}:${n}`, refreshToken: `x-rt:${TAGS[other]}:${n}`, expiresAt: nowS() + 3600 });
          return { k: "crossAccepted" };
        } catch (e) {
          return { k: "crossRefused", msg: String((e as Error).message) };
        }
      }
    }
  }

  let settled = 0;
  c.ops.forEach((_op, i) =>
    setTimeout(() => {
      evs.push({ e: "opStart", seq: seq++, time: now(), op: i });
      runOp(i)
        .catch((e: unknown): Outcome => ({
          k: "err",
          refreshError: e instanceof RefreshError,
          terminal: e instanceof RefreshError ? e.terminal : undefined,
          msg: String((e as Error)?.message ?? e),
          retryAfterMs: e instanceof RefreshError ? e.retryAfterMs : undefined,
        }))
        .then((out) => {
          evs.push({ e: "opEnd", seq: seq++, time: now(), op: i, out });
          settled++;
        });
    }, c.ops[i].at),
  );

  let stuck = false;
  let idle = 0;
  for (let steps = 0; ; steps++) {
    await flush();
    await flush();
    if (settled === c.ops.length && gates.length === 0) break;
    if (steps > 50_000) {
      stuck = true;
      break;
    }
    const timers = vi.getTimerCount();
    if (gates.length && (timers === 0 || rng() < 0.85)) {
      const g = gates.splice(Math.floor(rng() * gates.length), 1)[0];
      g();
      idle = 0;
      continue;
    }
    if (timers > 0) {
      vi.advanceTimersToNextTimer();
      idle = 0;
      continue;
    }
    if (++idle > 50) {
      stuck = true;
      break;
    }
  }
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  return { c, evs, stuck, preTagViolations, initial };
}

// ---- the reference model: the rules as quoted in REPORT.md, checked over the trace ----

export type Prop = "P1" | "P2" | "P3" | "P4" | "P5" | "P6";
export type Verdict = { violations: { prop: Prop | "P0"; msg: string }[]; relevant: Record<Prop, boolean> };

const freshAt = (t: SpotifyTokens, ms: number) => ms / 1000 < t.expiresAt - 60;
const endpointMinted = (t: SpotifyTokens) => t.accessToken.startsWith("at:");

export function check(run: Run): Verdict {
  const { c, evs } = run;
  const v: Verdict["violations"] = [];
  const relevant: Record<Prop, boolean> = { P1: false, P2: false, P3: false, P4: false, P5: false, P6: false };
  if (run.stuck) v.push({ prop: "P0", msg: "ops never settled" });
  const opUid = (i: number) => UIDS[c.ops[i].uid] as string;
  const starts = new Map<number, Ev & { e: "opStart" }>();
  const ends = new Map<number, Ev & { e: "opEnd" }>();
  for (const e of evs) {
    if (e.e === "opStart") starts.set(e.op, e);
    if (e.e === "opEnd") ends.set(e.op, e);
  }

  // P1: no uid ever receives or stores another uid's tokens; a mixed owner is refused (PR1, PR2).
  for (const s of run.preTagViolations) v.push({ prop: "P1", msg: s });
  for (const [i, e] of ends) {
    const uid = opUid(i);
    if (e.out.k === "token") {
      const t = e.out.t;
      if (t.uid !== uid || tagOf(t.accessToken) !== tagOfUid(uid) || tagOf(t.refreshToken) !== tagOfUid(uid))
        v.push({ prop: "P1", msg: `op ${i} (${uid}) received ${t.uid}/${t.accessToken}/${t.refreshToken}` });
    }
    if (c.ops[i].kind === "cross") {
      relevant.P1 = true;
      if (e.out.k !== "crossRefused" || !/token owner mismatch/.test(e.out.msg))
        v.push({ prop: "P1", msg: `op ${i} cross-owner setTokens answered ${JSON.stringify(e.out)}` });
    }
  }
  for (const e of evs) if (e.e === "set" && e.tok.accessToken.startsWith("x-")) v.push({ prop: "P1", msg: `cross token written to ${e.uid}` });
  {
    const open = new Set<string>();
    for (const e of evs) {
      if (e.e === "fetchStart") {
        if ([...open].some((u) => u !== e.uid)) relevant.P1 = true;
        open.add(e.uid);
      }
      if (e.e === "fetchEnd") open.delete(e.uid);
    }
  }

  // P2: in one instance, a uid's endpoint calls never overlap (PR6). Two-instance cases skip it.
  if (c.insts === 1) {
    const inFlight = new Map<string, number>();
    const opsOpen = new Map<string, number>();
    for (const e of evs) {
      if (e.e === "opStart" && ["get", "jwt", "jwtCookie"].includes(c.ops[e.op].kind)) opsOpen.set(opUid(e.op), (opsOpen.get(opUid(e.op)) ?? 0) + 1);
      if (e.e === "opEnd" && ["get", "jwt", "jwtCookie"].includes(c.ops[e.op].kind)) opsOpen.set(opUid(e.op), (opsOpen.get(opUid(e.op)) ?? 0) - 1);
      if (e.e === "fetchStart") {
        const n = (inFlight.get(e.uid) ?? 0) + 1;
        inFlight.set(e.uid, n);
        if ((opsOpen.get(e.uid) ?? 0) >= 2) relevant.P2 = true;
        if (n > 1) v.push({ prop: "P2", msg: `${n} endpoint calls for ${e.uid} in flight at once (seq ${e.seq})` });
      }
      if (e.e === "fetchEnd") inFlight.set(e.uid, (inFlight.get(e.uid) ?? 1) - 1);
    }
  }

  // P3: a refresh's write is a CAS on a refresh token, so after a logout the row stays absent
  // until a sign-in or a cookie migration writes one (PR3).
  {
    const loggedOut = new Set<string>();
    const fetchOpen = new Map<string, number>();
    for (const e of evs) {
      if (e.e === "fetchStart") fetchOpen.set(e.uid, (fetchOpen.get(e.uid) ?? 0) + 1);
      if (e.e === "logout") {
        loggedOut.add(e.uid);
        if ((fetchOpen.get(e.uid) ?? 0) > 0) relevant.P3 = true;
      }
      if (e.e === "set") {
        if (endpointMinted(e.tok) && typeof e.from !== "string")
          v.push({ prop: "P3", msg: `refresh write for ${e.uid} with from=${JSON.stringify(e.from)} (seq ${e.seq})` });
        if (e.applied && loggedOut.has(e.uid)) {
          if (endpointMinted(e.tok)) v.push({ prop: "P3", msg: `refresh write ${e.tok.accessToken} landed after ${e.uid}'s logout (seq ${e.seq})` });
          else loggedOut.delete(e.uid);
        }
      }
      if (e.e === "set" && endpointMinted(e.tok)) fetchOpen.set(e.uid, 0);
    }
  }

  // P4: a clear runs only on a row that is absent, or holds a refresh token the endpoint has
  // refused and no fresh access token (PR4). Checked on the row the clear actually deleted.
  {
    const refused = new Set<string>();
    for (const e of evs) {
      if (e.e === "fetchEnd" && (e.answer === "grant" || e.answer === "deadGrant")) refused.add(e.rt);
      if (e.e === "clear") {
        relevant.P4 = true;
        const b = e.before;
        if (b && freshAt(b, e.time)) v.push({ prop: "P4", msg: `clear deleted ${e.uid}'s FRESH row ${b.accessToken}/${b.refreshToken} (seq ${e.seq})` });
        else if (b && !refused.has(b.refreshToken)) v.push({ prop: "P4", msg: `clear deleted ${e.uid}'s row on ${b.refreshToken}, which the endpoint never refused (seq ${e.seq})` });
      }
    }
  }

  // P5: only invalid_grant is terminal: a clear, a null from getValidAccessToken or a signed-out
  // jwt needs no row or an invalid_grant for that uid; getValidAccessToken never rejects terminal (PR5).
  {
    const rowsAt = new Map<string, boolean>([...run.initial.keys()].map((k) => [k, true]));
    const absentDuring = new Map<number, boolean>();
    const grantDuring = new Map<number, boolean>();
    const open = new Set<number>();
    const grantSeen = new Set<string>();
    for (const e of evs) {
      if (e.e === "opStart") {
        open.add(e.op);
        if (!rowsAt.get(opUid(e.op))) absentDuring.set(e.op, true);
      }
      if (e.e === "opEnd") open.delete(e.op);
      if (e.e === "set" && e.applied) rowsAt.set(e.uid, true);
      if (e.e === "clear" || e.e === "logout") {
        rowsAt.set(e.uid, false);
        for (const i of open) if (opUid(i) === e.uid) absentDuring.set(i, true);
      }
      if (e.e === "fetchEnd" && (e.answer === "grant" || e.answer === "deadGrant")) {
        grantSeen.add(e.uid);
        for (const i of open) if (opUid(i) === e.uid) grantDuring.set(i, true);
      }
      if (e.e === "fetchEnd" && !["okRot", "okSame", "grant", "deadGrant"].includes(e.answer)) relevant.P5 = true;
      if (e.e === "clear" && !grantSeen.has(e.uid)) v.push({ prop: "P5", msg: `clear of ${e.uid} with no invalid_grant before it (seq ${e.seq})` });
    }
    for (const [i, e] of ends) {
      const k = c.ops[i].kind;
      if ((k === "get" && e.out.k === "null") || (k.startsWith("jwt") && e.out.k === "signedOut")) {
        if (!absentDuring.get(i) && !grantDuring.get(i))
          v.push({ prop: "P5", msg: `op ${i} (${k}, ${opUid(i)}) logged out with a row present throughout and no invalid_grant` });
      }
      if (k === "get" && e.out.k === "err" && e.out.terminal) v.push({ prop: "P5", msg: `op ${i} getValidAccessToken rejected terminal: ${e.out.msg}` });
    }
  }

  // P6: a Retry-After holds that uid's refreshes in this instance and no other uid's (PR7).
  if (c.insts === 1) {
    const holds = evs.filter((e): e is Ev & { e: "fetchEnd" } => e.e === "fetchEnd" && !!e.holdMs);
    for (const h of holds) {
      for (const e of evs) {
        if (e.e === "fetchStart" && e.seq > h.seq && e.time < h.time + h.holdMs!) {
          if (e.uid === h.uid) v.push({ prop: "P6", msg: `${e.uid} called the endpoint at +${e.time - h.time} ms inside its ${h.holdMs} ms hold (seq ${e.seq})` });
          else relevant.P6 = true;
        }
      }
      for (const [i, s] of starts) if (opUid(i) === h.uid && s.time >= h.time && s.time < h.time + h.holdMs! && s.seq > h.seq) relevant.P6 = true;
    }
    // The hold is set when the shared refresh settles (token-core.ts:217-218), after the unlock's
    // store round trip, so it may run past the answer + Retry-After by that round trip: measure
    // its end from the settle (the first op of that uid ending on the answer's RefreshError).
    const settle = (h: Ev & { e: "fetchEnd" }) => {
      for (const e of evs)
        if (e.e === "opEnd" && e.seq > h.seq && opUid(e.op) === h.uid && e.out.k === "err" && e.out.retryAfterMs === h.holdMs && e.out.msg.startsWith("token endpoint ") && !/rate-limited/.test(e.out.msg))
          return e.time;
      return h.time;
    };
    for (const [i, e] of ends) {
      if (e.out.k === "err" && /rate-limited \(Retry-After\)/.test(e.out.msg)) {
        const uid = opUid(i);
        const cover = holds.some((h) => h.uid === uid && h.seq < e.seq && e.time < settle(h) + h.holdMs!);
        if (!cover) v.push({ prop: "P6", msg: `op ${i} (${uid}) got a Retry-After hold no answer for ${uid} set` });
      }
    }
  }
  return { violations: v, relevant };
}

export async function fails(c: Case, prop: Prop | "P0"): Promise<boolean> {
  const r = check(await runCase(c));
  return r.violations.some((x) => x.prop === prop);
}

// Shrink by a small loop: drop ops and answers, fewer uids and instances, simpler rows and
// start times, until no candidate still fails the property.
export async function shrink(c0: Case, prop: Prop | "P0"): Promise<Case> {
  let cur = c0;
  for (let changed = true; changed; ) {
    changed = false;
    const cands: Case[] = [];
    for (let i = 0; i < cur.ops.length; i++) cands.push({ ...cur, ops: cur.ops.filter((_, j) => j !== i) });
    for (let i = 0; i < cur.answers.length; i++) cands.push({ ...cur, answers: cur.answers.filter((_, j) => j !== i) });
    if (cur.uids === 3 && cur.ops.every((o) => o.uid < 2 && !(o.kind === "cross" && o.uid === 1)))
      cands.push({ ...cur, uids: 2, rows: cur.rows.slice(0, 2) });
    if (cur.insts === 2) cands.push({ ...cur, insts: 1, ops: cur.ops.map((o) => ({ ...o, inst: 0 })) });
    for (let u = 0; u < cur.uids; u++)
      for (const r of ["none", "expired"] as RowInit[])
        if (cur.rows[u] !== r && !(cur.rows[u] === "none" && r === "expired")) cands.push({ ...cur, rows: cur.rows.map((x, j) => (j === u ? r : x)) });
    for (let i = 0; i < cur.ops.length; i++) if (cur.ops[i].at !== 0) cands.push({ ...cur, ops: cur.ops.map((o, j) => (j === i ? { ...o, at: 0 } : o)) });
    for (let i = 0; i < cur.answers.length; i++) if (cur.answers[i] !== "okRot") cands.push({ ...cur, answers: cur.answers.map((a, j) => (j === i ? "okRot" : a)) });
    for (const cand of cands) {
      if (await fails(cand, prop)) {
        cur = cand;
        changed = true;
        break;
      }
    }
  }
  return cur;
}
