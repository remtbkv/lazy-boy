// Lane 71807, finding 71806-F2: the tick moved a friend to `removed` after two "not registered"
// refusals and wrote no `events` row, so the hourly health check stayed green until the `removed`
// clock passed seven days (app-db.ts readHealth). The tick now records a `removed` event with the
// move, which the next check reports once as `event`. The harness is t4-tick.test.ts's.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta, readHealth } from "@/lib/app-db";
import { healthVerdict, isolationCount } from "@/lib/health";
import { mintUid, type Uid } from "@/lib/identity";
import { runTick } from "@/lib/sync/tick";
import { freshAppDb, seedUser } from "./harness";
import { ZEN, memoryStepStore, stubCronSecrets, tickDeps, tickSpotify, type Script } from "./tick-harness";

const A: Uid = mintUid("aaaaaaaaaaaa");
const B: Uid = mintUid("bbbbbbbbbbbb");
const NOW = Date.UTC(2026, 9, 16, 18, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;

let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
let stores: { [k: string]: ReturnType<typeof memoryStepStore> };

const healthy = (uid: string): Script => ({
  player: { trackId: `${uid}-now`, isPlaying: true, progressMs: 5_000 },
  recent: [{ trackId: `${uid}-t1`, playedAt: "2026-10-16T17:55:00.000Z" }],
});

function refuse(...uids: string[]) {
  const spotify = tickSpotify({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) });
  const inner = spotify.fetch.getMockImplementation()!;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const bearer = new Headers(init?.headers).get("authorization");
      if (uids.some((u) => bearer === `Bearer at-${u}`)) {
        return new Response("Check settings on developer.spotify.com/dashboard, the user may not be registered.", { status: 403 });
      }
      return inner(input, init);
    }),
  );
}

// Everything the route feeds the verdict besides the app database, all healthy.
const healthyRest = {
  ownerCapture: { ok: true, staleForMs: 0, reason: null },
  dailyAgeMs: HOUR,
  quotaAhead: false,
  budgetMode: "normal",
  meterAgeMs: MIN,
} as const;

async function verdictAt(at: number) {
  const { app } = await readHealth(at);
  return healthVerdict({ ...healthyRest, isolationEvents: isolationCount(app), app });
}

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  await seedUser(db.raw(), { uid: A, status: "active" });
  await seedUser(db.raw(), { uid: B, status: "active", admin: true });
  for (const u of [A, B]) await q("INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (:u, 'v1.x', 0, 0)", { u });
  stores = { [A]: memoryStepStore(A), [B]: memoryStepStore(B) };
  stubCronSecrets();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  db.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("lane 71807, 71806-F2: a friend the tick removes", () => {
  it("is reported once, by the next hourly health check", async () => {
    refuse(A);
    await runTick(tickDeps({ now: () => NOW, stores }).deps, ZEN);
    expect(await q("SELECT code FROM events")).toEqual([]);
    await runTick(tickDeps({ now: () => NOW + 4 * MIN, stores }).deps, ZEN);
    // Setup holds: the friend is removed, so no tick leases them again.
    expect((await q("SELECT status FROM users WHERE uid = :u", { u: A }))[0].status).toBe("removed");

    // The move writes one event naming the friend, at the tick's time.
    expect(await q("SELECT at, uid, code, alarmed FROM events")).toEqual([{ at: NOW + 4 * MIN, uid: A, code: "removed", alarmed: 0 }]);

    // The first check after it is red with `event`, and the event is spent there.
    expect(await verdictAt(NOW + HOUR)).toEqual({ ok: false, reasons: ["event"], unchecked: [] });
    expect(await verdictAt(NOW + 2 * HOUR)).toEqual({ ok: true, reasons: [], unchecked: [] });
  });

  it("the admin refused alone is never removed and records no removal", async () => {
    refuse(B);
    await runTick(tickDeps({ now: () => NOW, stores }).deps, ZEN);
    await runTick(tickDeps({ now: () => NOW + 4 * MIN, stores }).deps, ZEN);
    expect((await q("SELECT status FROM users WHERE uid = :u", { u: B }))[0].status).toBe("active");
    expect(await q("SELECT code FROM events WHERE code = 'removed'")).toEqual([]);
  });
});
