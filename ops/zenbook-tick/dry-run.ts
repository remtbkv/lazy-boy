// The worker against fakes (lane 71797): `node worker.mjs --dry-run` on the Zenbook, and
// tests/lane71797-worker.test.ts on the Mac. Two users, an admin and a friend; the bundle's
// real runTick, handoff.ts's worker queue and the lease client, over an app database in memory,
// stores in memory, a fake lease answering the /api/cron/lease protocol and a fake Spotify
// answering per bearer. No network, no file, no credential: every token is a made-up string.
import type { Claim, ClaimedUser, OwnerAlarmRow, Release } from "@/lib/app-db";
import { mintUid, type Uid } from "@/lib/identity";
import type { RecentPlay, StepStore } from "@/lib/sync/step";
import type { ProbeState } from "@/lib/harvest-policy";
import type { TickQueue } from "@/lib/sync/tick";
import { WORKER_AT, workerAlive } from "@/lib/sync/handoff";
import { workerTickDeps } from "./deps";
import { LeaseClient } from "./lease-client";
import { WorkerNet } from "./net-watch";
import { TickWorker } from "./worker";

type Row = {
  uid: Uid;
  isAdmin: boolean;
  status: string;
  state: string;
  nextProbeAt: number;
  nextRescanAt: number | null;
  failures: number;
  lastError: string | null;
  lastHarvestAt: number | null;
  lastOkAt: number | null;
  leaseOwner: string | null;
  leaseUntil: number | null;
  quotaDay: string | null;
  rpCalls: number;
  /** Whether the user has a `user_tokens` row: the claim's blob is null without one (Log out). */
  hasToken: boolean;
};

/** The app database's tick statements over two rows in memory, with app-db.ts's semantics: the
 *  stamp's window, the claim's due rule and 50 s lease, the release's compare-and-set. */
export function memoryQueue(users: { uid: Uid; isAdmin: boolean }[], start: number) {
  const meta = new Map<string, string>();
  const events: { code: string; uid: string | null }[] = [];
  const rows = new Map<string, Row>(
    users.map((u) => [
      u.uid,
      { ...u, status: "active", state: "idle", nextProbeAt: start, nextRescanAt: null, failures: 0, lastError: null, lastHarvestAt: null, lastOkAt: null, leaseOwner: null, leaseUntil: null, quotaDay: null, rpCalls: 0, hasToken: true },
    ]),
  );
  const claimed = (r: Row): ClaimedUser =>
    ({
      uid: r.uid,
      dbName: `db-${r.uid}`,
      spotifyId: `sp-${r.uid}`,
      isAdmin: r.isAdmin,
      // A made-up blob while the row has a token (the worker never decrypts it; lane 71727 row 4).
      blob: r.hasToken ? "v1.made-up" : null,
      expiresAt: r.hasToken ? 0 : null,
      state: r.state,
      nextProbeAt: r.nextProbeAt,
      nextRescanAt: r.nextRescanAt,
      failures: r.failures,
      lastError: r.lastError,
      lastHarvestAt: r.lastHarvestAt,
      quotaDay: r.quotaDay,
      rpCalls: r.rpCalls,
    }) as ClaimedUser;
  const queue: TickQueue = {
    readOwnerAlarm: async (): Promise<OwnerAlarmRow> => ({ adminStatus: "active", adminHasToken: true, decryptUsers: 0, adminDecrypt: false }),
    stampTick: async (now, windowMs) => {
      const at = Number(meta.get("tick_at") ?? 0);
      if (meta.has("tick_at") && !(at < now - windowMs)) return false;
      meta.set("tick_at", String(now));
      return true;
    },
    claimDueUsers: async (o) => {
      const due = o.overdueMs === undefined ? o.now + 30_000 : o.now - o.overdueMs;
      const leased: ClaimedUser[] = [];
      for (const r of rows.values()) {
        if (r.status !== "active" || r.nextProbeAt > due || (r.leaseUntil !== null && r.leaseUntil >= o.now)) continue;
        r.leaseOwner = o.tick;
        r.leaseUntil = o.now + 50_000;
        leased.push(claimed(r));
      }
      // Built as the claim's fields this code names; a later field (a branch's) reads as absent.
      return {
        users: leased,
        rpTotal: [...rows.values()].reduce((n, r) => n + r.rpCalls, 0),
        activeUsers: rows.size,
        dailyAt: meta.has("daily_at") ? Number(meta.get("daily_at")) : null,
        cooldowns: {},
        rpProbation: false,
        okRecent: [...rows.values()].filter((r) => r.lastOkAt !== null).map((r) => ({ uid: r.uid, at: r.lastOkAt! })),
      } as Claim;
    },
    claimUser: async () => {
      throw new Error("the worker never runs the open app's claim");
    },
    releaseLease: async (uid, tick, now, w: Release) => {
      const r = rows.get(uid);
      if (!r || r.leaseOwner !== tick || (r.leaseUntil ?? 0) < now) return false;
      Object.assign(r, {
        state: w.state,
        nextProbeAt: w.nextProbeAt,
        failures: w.failures,
        lastError: w.lastError,
        lastOkAt: w.lastOkAt ?? r.lastOkAt,
        lastHarvestAt: w.lastHarvestAt ?? r.lastHarvestAt,
        leaseOwner: null,
        leaseUntil: null,
      });
      return true;
    },
    countRpCall: async (uid, day) => {
      const r = rows.get(uid)!;
      r.rpCalls = r.quotaDay === day ? r.rpCalls + 1 : 1;
      r.quotaDay = day;
      return r.rpCalls;
    },
    extendCooldown: async () => {},
    moveStatus: async (uid, from, to) => {
      const r = rows.get(uid);
      if (!r || r.status !== from) return false;
      r.status = to;
      return true;
    },
    recordAppEvent: async (code, uid) => void events.push({ code, uid }),
    grantFailuresSince: async () => ({ users: 0, admin: false }),
    claimRescan: async (uid, now, retryAt) => {
      const r = rows.get(uid)!;
      if (r.nextRescanAt !== null && r.nextRescanAt > now) return false;
      r.nextRescanAt = retryAt;
      return true;
    },
    scheduleRescan: async (uid, at) => void (rows.get(uid)!.nextRescanAt = at),
    acquireAppLock: async () => null,
    releaseAppLock: async () => {},
    setAppMeta: async (k, v) => void meta.set(k, v),
    getAppMeta: async (k) => meta.get(k) ?? null,
    // Converge's queue (land 71758): the join counts for the Zenbook's reply, the dead-grant pair (no grant dies in
    // the dry run), and the open tab's stamp, which the worker never sends.
    countOpenRequests: async () => ({ join: 0, robot: 0 }),
    markGrantDead: async () => false,
    decideDeadGrant: async () => "expired" as const,
    stampTab: async () => {},
  };
  return { queue, meta, rows, events };
}

/** A user's store in memory, recording every play it is handed. */
export function memoryStore(): { store: StepStore; handed: string[]; probe: () => ProbeState | null } {
  let probe: ProbeState | null = null;
  const handed: string[] = [];
  const store: StepStore = {
    readProbe: async () => probe,
    writeProbe: async (p) => void (probe = p),
    recordHarvest: async (plays: RecentPlay[]) => {
      for (const p of plays) handed.push(p.track.id);
      return { added: plays.length };
    },
    rescanLibrary: async () => "done" as const,
  };
  return { store, handed, probe: () => probe };
}

const track = (id: string) => ({ id, name: `name ${id}`, uri: `spotify:track:${id}`, type: "track", artists: [{ name: "artist" }], album: { name: "album", images: [] }, duration_ms: 180_000 });

/** Spotify answering per bearer `at-<uid>`; every call is logged with the bearer it carried. */
export function fakeSpotify(now: () => number) {
  const calls: { path: string; bearer: string | null }[] = [];
  const f = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const auth = new Headers(init?.headers).get("authorization");
    const bearer = auth?.startsWith("Bearer ") ? auth.slice(7) : null;
    calls.push({ path: url.pathname, bearer });
    if (!bearer?.startsWith("at-")) return new Response("no token", { status: 401 });
    const who = bearer.slice(3);
    if (url.pathname === "/v1/me/player") return Response.json({ is_playing: true, progress_ms: 5_000, item: track(`${who}-now`) });
    if (url.pathname === "/v1/me/player/recently-played") {
      const at = new Date(now() - 120_000).toISOString();
      return Response.json({ items: [{ track: track(`${who}-t1`), played_at: at, context: null }] });
    }
    return new Response("not scripted", { status: 404 });
  };
  return { calls, fetch: f };
}

/** The /api/cron/lease protocol over made-up tokens: `at-<uid>` for an hour, a store token for 2. */
/** `signups`: what the reply names as Vercel's SIGNUPS ("invite" unless given; null names none);
 *  `friendsLinking`: Vercel's FRIENDS_LINKING (named only when given). */
export function fakeLease(now: () => number, o: { refuse?: boolean; signups?: "owner" | "invite" | null; friendsLinking?: boolean } = {}) {
  const signups = o.signups === undefined ? "invite" : o.signups;
  const asked: { store: boolean; uids: string[] }[] = [];
  const f = async (_url: string, init?: RequestInit): Promise<Response> => {
    const date = new Date(now()).toUTCString();
    if (o.refuse) return new Response(JSON.stringify({ ok: false, error: "forbidden" }), { status: 401, headers: { date } });
    const body = JSON.parse(String(init?.body ?? "{}")) as { store?: boolean; uids?: string[] };
    asked.push({ store: !!body.store, uids: body.uids ?? [] });
    return Response.json(
      {
        ok: true,
        at: now(),
        ...(signups ? { signups } : {}),
        ...(o.friendsLinking === undefined ? {} : { friendsLinking: o.friendsLinking }),
        tokens: (body.uids ?? []).map((uid) => ({ uid, accessToken: `at-${uid}`, expiresAt: Math.floor(now() / 1000) + 3600 })),
        refused: [],
        ...(body.store ? { store: { token: "store-made-up", expiresAt: now() + 7_200_000, telemetryToken: null } } : {}),
      },
      { headers: { date } },
    );
  };
  return { asked, fetch: f };
}

/** The telemetry store in memory, seated in db.ts's process memo (`globalThis.__lbTelemetry`, the
 *  seam tests/telemetry-schema-guard.test.ts clears). Without it the Spotify client's log write
 *  opens db.ts's file fallback, which makes `data/` in the working directory. */
export function memoryTelemetry() {
  const statements: string[] = [];
  const result = { rows: [], columns: [], columnTypes: [], rowsAffected: 1, lastInsertRowid: undefined };
  const sqlOf = (s: unknown) => (typeof s === "string" ? s : String((s as { sql?: string }).sql ?? ""));
  const client = {
    execute: async (s: unknown) => (statements.push(sqlOf(s)), result),
    batch: async (ss: unknown[]) => ss.map((s) => (statements.push(sqlOf(s)), result)),
    executeMultiple: async () => {},
    close: () => {},
  };
  const g = globalThis as { __lbTelemetry?: Map<"telemetry", Promise<unknown>> };
  const prev = g.__lbTelemetry;
  return {
    statements,
    seat: () => void (g.__lbTelemetry = new Map([["telemetry", Promise.resolve(client)]])),
    restore: () => void (prev ? (g.__lbTelemetry = prev) : delete g.__lbTelemetry),
  };
}

export type DryRunResult = { pass: boolean; checks: Record<string, boolean>; ticks: unknown[] };

/** Two ticks a minute apart, then the checks. Restores the global fetch and telemetry memo it
 *  replaced. */
export async function runDryRun(): Promise<DryRunResult> {
  const admin = mintUid("aaaaaaaaaaaa");
  const friend = mintUid("bbbbbbbbbbbb");
  let clock = Date.now();
  const now = () => clock;
  const mq = memoryQueue(
    [
      { uid: admin, isAdmin: true },
      { uid: friend, isAdmin: false },
    ],
    clock,
  );
  const stores = { [admin]: memoryStore(), [friend]: memoryStore() };
  const spotify = fakeSpotify(now);
  const leaseApi = fakeLease(now);
  const lease = new LeaseClient({ url: "https://lease.invalid/api/cron/lease", secret: "x".repeat(32), fetch: leaseApi.fetch, now: () => Date.now() });
  const net = new WorkerNet(() => lease.lastFailAt);
  const realFetch = globalThis.fetch;
  globalThis.fetch = net.wrap(spotify.fetch) as typeof fetch;
  const telemetry = memoryTelemetry();
  telemetry.seat();
  let chores = 0;
  const worker = new TickWorker({
    lease,
    net,
    probeSpotify: async () => true,
    log: () => {},
    deps: (after, signups) => {
      const d = workerTickDeps({ tokenFor: (uid) => lease.tokenFor(uid), dropToken: (uid) => lease.drop(uid), net, after, signups, queue: mq.queue, storeFor: (u) => stores[u.uid].store, budgetMode: async () => "normal", now });
      return {
        ...d,
        dailyChores: async () => {
          chores++;
        },
      };
    },
  });
  const ticks: unknown[] = [];
  try {
    ticks.push(await worker.once());
    clock += 61_000;
    ticks.push(await worker.once());
  } finally {
    globalThis.fetch = realFetch;
    telemetry.restore();
  }
  const first = ticks[0] as { ran: boolean; status?: number; codes?: Record<string, number> };
  const bearersOf = (uid: string) => [...new Set(spotify.calls.filter((c) => c.path.startsWith("/v1/me/player")).map((c) => c.bearer).filter((b) => b?.endsWith(uid)))];
  const checks = {
    "tick 1 ran and both steps ok": first.ran && first.status === 200 && first.codes?.ok === 2,
    "each user's calls carry their own token only": bearersOf(admin).join() === `at-${admin}` && bearersOf(friend).join() === `at-${friend}`,
    "each store holds only its own plays": stores[admin].handed.every((id) => id.startsWith(admin)) && stores[friend].handed.every((id) => id.startsWith(friend)) && stores[admin].handed.length > 0 && stores[friend].handed.length > 0,
    "one lease for the store, one for both users' tokens": leaseApi.asked.length === 2 && leaseApi.asked[0].store && leaseApi.asked[1].uids.length === 2,
    "worker_at stamped and the standby reads it alive": workerAlive(Number(mq.meta.get(WORKER_AT)), clock),
    "the daily chores never ran on the worker": chores === 0,
    "both users released two minutes on": [...mq.rows.values()].every((r) => r.leaseOwner === null && r.nextProbeAt > clock - 61_000 + 60_000),
    "each Spotify call logged to the telemetry stand-in": telemetry.statements.filter((s) => s.includes("INSERT INTO api_log")).length === spotify.calls.length,
  };
  return { pass: Object.values(checks).every(Boolean), checks, ticks };
}
