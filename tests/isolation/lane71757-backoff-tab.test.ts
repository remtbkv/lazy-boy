// Lane 71757, lane 71739's finding 4: a step that works for a user in backoff (an open tab's load,
// which claims early) ends the backoff. Before, its release kept the backoff's due time (keepsDue
// held for any due time over 30 s away), so the cron left the user alone for up to 60 more minutes
// after Spotify had recovered. A user claimed early who is not in backoff still keeps their due time.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta } from "@/lib/app-db";
import { mintUid, type Uid } from "@/lib/identity";
import { runOpenApp, runTick } from "@/lib/sync/tick";
import { freshAppDb, seedUser } from "./harness";
import { ZEN, memoryStepStore, stubCronSecrets, tickDeps, tickSpotify, type Script } from "./tick-harness";

const A: Uid = mintUid("aaaaaaaaaaaa");
const B: Uid = mintUid("bbbbbbbbbbbb");
const NOW = Date.UTC(2026, 9, 16, 18, 0);
const MIN = 60_000;

let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
let stores: { [k: string]: ReturnType<typeof memoryStepStore> };

const healthy = (uid: string): Script => ({
  player: { trackId: `${uid}-now`, isPlaying: true, progressMs: 5_000 },
  recent: [{ trackId: `${uid}-t1`, playedAt: "2026-10-16T17:55:00.000Z" }],
});

async function row(uid: string) {
  return (await q("SELECT * FROM sync_state WHERE uid = :u", { u: uid }))[0];
}

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  await seedUser(db.raw(), { uid: A, status: "active" });
  await seedUser(db.raw(), { uid: B, status: "active", admin: true });
  for (const u of [A, B]) await q("INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (:u, 'v1.x', 0, 0)", { u });
  // B is not due, so the ticks below serve A alone.
  await q("INSERT INTO sync_state (uid, state, next_probe_at) VALUES (:u, 'idle', :t)", { u: B, t: NOW + 3_600_000 });
  stores = { [A]: memoryStepStore(A), [B]: memoryStepStore(B) };
  vi.stubGlobal("fetch", tickSpotify({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) }).fetch);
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

describe("lane 71757 (71739 finding 4): a tab's success ends a backoff", () => {
  it("A at the top of the ladder (60 minutes out) opens the app and it works: A rejoins the cron at their phase, 90 to 210 s out", async () => {
    await q("INSERT INTO sync_state (uid, state, next_probe_at, failures, last_error) VALUES (:u, 'backoff', :t, 6, 'spotify-error')", {
      u: A,
      t: NOW + 60 * MIN,
    });
    expect(await runOpenApp(tickDeps({ now: () => NOW, stores }).deps, { uid: A, load: true })).toMatchObject({ ran: true, outcome: "ok" });
    const s = await row(A);
    expect(s).toMatchObject({ state: "active", failures: 0, last_error: null, last_ok_at: NOW, lease_owner: null });
    expect(Number(s.next_probe_at) - NOW).toBeGreaterThan(90_000);
    expect(Number(s.next_probe_at) - NOW).toBeLessThanOrEqual(210_000);

    // The cron's tick 4 minutes on serves A.
    const r = await runTick(tickDeps({ now: () => NOW + 4 * MIN, stores }).deps, ZEN);
    expect((r.detail!.steps as { uid: string }[]).map((x) => x.uid)).toEqual([A]);
  });

  it("…a tab's step that fails during the backoff still moves A one rung up", async () => {
    vi.stubGlobal("fetch", tickSpotify({ [`at-${A}`]: { player: 500, recent: 500 }, [`at-${B}`]: healthy(B) }).fetch);
    await q("INSERT INTO sync_state (uid, state, next_probe_at, failures, last_error) VALUES (:u, 'backoff', :t, 2, 'spotify-error')", {
      u: A,
      t: NOW + 4 * MIN,
    });
    await runOpenApp(tickDeps({ now: () => NOW, stores }).deps, { uid: A, load: true });
    expect(await row(A)).toMatchObject({ state: "backoff", failures: 3, next_probe_at: NOW + 8 * MIN });
  });

  it("a user claimed early who is not in backoff keeps their due time", async () => {
    await q("INSERT INTO sync_state (uid, state, next_probe_at) VALUES (:u, 'idle', :t)", { u: A, t: NOW + 90_000 });
    expect(await runOpenApp(tickDeps({ now: () => NOW, stores }).deps, { uid: A, load: true })).toMatchObject({ ran: true, outcome: "ok" });
    expect(await row(A)).toMatchObject({ next_probe_at: NOW + 90_000, failures: 0 });
  });
});
