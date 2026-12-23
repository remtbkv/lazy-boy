// Lane 71726 (QUEUE 70597-5): a cron tick's telemetry rows land although cron-job.org's reply
// goes out before the tick runs. The tick runs on the production wiring (tick-deps.ts's
// liveTickDeps().after and stepStoreOf) and the real Spotify client, on Next's real after()
// (tests/lane71726-vercel-after.ts); the telemetry store answers in 300 ms, and a row still in
// flight when every waitUntil promise has settled is lost, as on Vercel.
//
// The bug: liveTickDeps handed the tick to after() as a PROMISE, which only waitUntil holds.
// Each afterResponse() the tick makes after the reply (a Spotify call's api_log row, the
// harvest's ledger row) is an after(fn) added once the callback queue drained: it runs, but no
// waitUntil promise waits for it, so the function freezes with the insert in flight.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getAppMeta } from "@/lib/app-db";
import { mintUid, type Uid } from "@/lib/identity";
import type { UserStore } from "@/lib/db";
import { runTick } from "@/lib/sync/tick";
import { freshAppDb, seedUser } from "./isolation/harness";
import { EXT, stubCronSecrets, tickDeps, tickSpotify } from "./isolation/tick-harness";
import { slowTelemetry, vercelRequest, type VercelRequest } from "./lane71726-vercel-after";

const w = vi.hoisted(async () => {
  // What Next's node runtime installs before any of its request stores load.
  const { AsyncLocalStorage } = await import("node:async_hooks");
  (globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage = AsyncLocalStorage;
  return { req: null as unknown as VercelRequest };
});
const box = await w;
const tel = slowTelemetry(() => box.req, 300);

// The CPU meter's after() callback, registered before the reply by cronCaller, here one with
// nothing due: it ends at once, so the queue drains before the tick's first write.
vi.mock("@/lib/budget/request-meter", async (orig) => {
  const { after } = await import("next/server");
  return {
    ...(await orig<Record<string, unknown>>()),
    meterRequest: () => after(async () => {}),
  };
});
// The api_log insert, on the telemetry store.
vi.mock("@/lib/db", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  logSpotifyRequest: (e: { uid: string; path: string }) => tel.write(`api_log ${e.uid} ${e.path}`),
}));
// The plays' write to the user's own database is not what this test is about.
vi.mock("@/lib/sync/history", () => ({ recordRecentPlays: async (_sp: unknown, _s: unknown, plays: unknown[]) => plays.length }));

const { liveTickDeps, stepStoreOf } = await import("@/lib/sync/tick-deps");

const A: Uid = mintUid("aaaaaaaaaaaa");
const B: Uid = mintUid("bbbbbbbbbbbb");
const NOW = Date.UTC(2026, 9, 16, 18, 0);
let db: ReturnType<typeof freshAppDb>;

/** A user's database as the step sees it: the probe, and the ledger row on the telemetry store. */
function userStore(uid: string): UserStore {
  return {
    readProbe: async () => null,
    writeProbe: async () => {},
    ledgerSyncCall: (reader: string) => tel.write(`ledger ${uid} ${reader}`),
  } as unknown as UserStore;
}

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  await seedUser(db.raw(), { uid: A, status: "active" });
  await seedUser(db.raw(), { uid: B, status: "active", admin: true });
  for (const u of [A, B]) {
    await db.raw().execute({ sql: "INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (?, 'v1.x', 0, 0)", args: [u] });
  }
  stubCronSecrets();
  const song = (uid: string) => ({ trackId: `${uid}-t1`, playedAt: "2026-10-16T17:55:00.000Z" });
  const script = (uid: string) => ({ player: { trackId: `${uid}-now`, isPlaying: true, progressMs: 5_000 }, recent: [song(uid)] });
  vi.stubGlobal("fetch", tickSpotify({ [`at-${A}`]: script(A), [`at-${B}`]: script(B) }).fetch);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  tel.rows.length = 0;
});
afterEach(() => {
  db.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it("cron-job.org's tick: every api_log and ledger row lands before the function freezes", async () => {
  box.req = vercelRequest();
  // No library rescan: the harvest's rows are the ones under test.
  const { deps } = tickDeps({ now: () => NOW, stores: {}, config: { rescanMinLeftMs: Number.MAX_SAFE_INTEGER } });
  deps.storeFor = (u) => stepStoreOf(userStore(u.uid), u.spotifyId);
  deps.after = liveTickDeps().after;

  const reply = await box.req.run(() => runTick(deps, EXT));
  expect(reply).toEqual({ status: 200, body: { ok: true } });
  expect(tel.rows).toEqual([]); // the reply went out first

  await box.req.respondAndFreeze();
  await new Promise((r) => setTimeout(r, 600)); // a write the freeze cut off would finish here, too late
  const want = [A, B].flatMap((u) => [
    `api_log ${u} /me/player`,
    `api_log ${u} /me/player/recently-played?limit=50`,
    `ledger ${u} sync_tick_landed`,
  ]);
  expect([...tel.rows].sort()).toEqual(want.sort());
});
