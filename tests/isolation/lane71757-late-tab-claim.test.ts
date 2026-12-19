// Lane 71757, lane 71739's finding 5: an open tab's claim rides the retrying store client (3
// attempts of 15 s) while its 50 s lease counts from the time taken before it was sent. A claim
// that lands over 20 s late hands the lease back with the user's row as it was and answers busy,
// so a 15 s step never runs on the last few seconds of a lease a cron tick could then take.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta } from "@/lib/app-db";
import { mintUid, type Uid } from "@/lib/identity";
import { appQueue, runOpenApp } from "@/lib/sync/tick";
import { freshAppDb, seedUser } from "./harness";
import { memoryStepStore, stubCronSecrets, tickDeps, tickSpotify, type Script } from "./tick-harness";

const A: Uid = mintUid("aaaaaaaaaaaa");
const B: Uid = mintUid("bbbbbbbbbbbb");
const NOW = Date.UTC(2026, 9, 16, 18, 0);

let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
let stores: { [k: string]: ReturnType<typeof memoryStepStore> };

const healthy = (uid: string): Script => ({
  player: { trackId: `${uid}-now`, isPlaying: true, progressMs: 5_000 },
  recent: [{ trackId: `${uid}-t1`, playedAt: "2026-10-16T17:55:00.000Z" }],
});

/** The app queue, its tab claim answering `lateMs` after it was sent (the clock moves on). */
function slowClaim(lateMs: number) {
  return {
    ...appQueue,
    claimUser: async (a: Parameters<typeof appQueue.claimUser>[0]) => {
      const c = await appQueue.claimUser(a);
      const real = Date.now.bind(Date);
      vi.spyOn(Date, "now").mockImplementation(() => real() + lateMs);
      return c;
    },
  };
}

async function row(uid: string) {
  return (await q("SELECT * FROM sync_state WHERE uid = :u", { u: uid }))[0];
}

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  await seedUser(db.raw(), { uid: A, status: "active" });
  await seedUser(db.raw(), { uid: B, status: "active", admin: true });
  for (const u of [A, B]) await q("INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (:u, 'v1.x', 0, 0)", { u });
  await q("INSERT INTO sync_state (uid, state, next_probe_at, failures, last_error) VALUES (:u, 'idle', :t, 0, NULL)", { u: A, t: NOW + 90_000 });
  stores = { [A]: memoryStepStore(A), [B]: memoryStepStore(B) };
  stubCronSecrets();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  db.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("lane 71757 (71739 finding 5): a tab's claim that lands late runs no step", () => {
  it("a claim answered 21 s late: busy, no Spotify call, the lease handed back and A's row as it was", async () => {
    const spotify = tickSpotify({ [`at-${A}`]: healthy(A) });
    vi.stubGlobal("fetch", spotify.fetch);
    const { deps } = tickDeps({ now: () => NOW, stores, queue: slowClaim(21_000) });
    expect(await runOpenApp(deps, { uid: A, load: true })).toEqual({ ran: false, reason: "busy" });
    expect(spotify.calls).toEqual([]);
    expect(await row(A)).toMatchObject({ lease_owner: null, lease_until: null, state: "idle", next_probe_at: NOW + 90_000, failures: 0, last_error: null, last_ok_at: null });
  });

  it("a claim answered 19 s late still runs the step", async () => {
    vi.stubGlobal("fetch", tickSpotify({ [`at-${A}`]: healthy(A) }).fetch);
    const { deps } = tickDeps({ now: () => NOW, stores, queue: slowClaim(19_000) });
    expect(await runOpenApp(deps, { uid: A, load: true })).toMatchObject({ ran: true, outcome: "ok" });
    expect(stores[A].plays.size).toBe(1);
  });
});
