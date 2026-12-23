// Lane 71789, finding 71784 F2: the cron step's Spotify clients never sleep on a rate limit. A
// short 429 (Retry-After 5, no QUOTA_EXCEEDED) used to be retried three times at 5.25 s each,
// 15.75 s against the step's 15 s, so the tick's deadline won and released the user as
// "timeout" into backoff, where step.ts names "rate-limited" as nobody's failure. The next tick
// is two minutes away. Its own file: client.ts keeps the shared cooldown in module state, so each
// case runs on its own fake wall clock, an hour past the last.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta } from "@/lib/app-db";
import { mintUid, type Uid } from "@/lib/identity";
import { runTick } from "@/lib/sync/tick";
import { freshAppDb, seedUser } from "./harness";
import { ZEN, memoryStepStore, stubCronSecrets, tickDeps } from "./tick-harness";

const R: Uid = mintUid("rrrrrrrrrrrr");
let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
let hour = 0;

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  await seedUser(db.raw(), { uid: R, status: "active", admin: true });
  await q("INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (:u, 'v1.x', 0, 0)", { u: R });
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

const throttled = () =>
  new Response('{"error":{"status":429,"message":"API rate limit exceeded"}}', { status: 429, headers: { "Retry-After": "5" } });

const rawTrack = (id: string) => ({
  id,
  name: `name ${id}`,
  uri: `spotify:track:${id}`,
  type: "track",
  artists: [{ name: `artist ${id}` }],
  album: { name: `album ${id}`, images: [] },
  duration_ms: 180_000,
});

/** One tick on its own wall clock (Date only; timers stay real, so a sleep in the client is real). */
async function tickAlone(fetchImpl: (path: string) => Response) {
  const sends: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).pathname;
      sends.push(path);
      return fetchImpl(path);
    }),
  );
  const now = Date.UTC(2026, 9, 16, 18, 0) + ++hour * 3_600_000;
  vi.useFakeTimers({ toFake: ["Date"], shouldAdvanceTime: true });
  vi.setSystemTime(now);
  const stores = { [R]: memoryStepStore(R) };
  const { deps, afters } = tickDeps({ now: () => now, stores, config: { signups: "owner" } });
  const began = performance.now();
  const r = await runTick(deps, ZEN);
  await Promise.allSettled(afters);
  const tookMs = performance.now() - began;
  const row = (await q("SELECT state, failures, last_error, rp_calls FROM sync_state"))[0];
  return { r, row, sends, tookMs };
}

describe("71784 F2: a short rate limit inside the cron's step", () => {
  it("on the probe: one send, released as rate-limited with no backoff", async () => {
    const { r, row, sends, tookMs } = await tickAlone(() => throttled());
    expect({ outcome: r.detail?.steps[0]?.outcome, state: row.state, failures: row.failures, last_error: row.last_error }).toEqual({
      outcome: "rate-limited",
      state: "idle",
      failures: 0,
      last_error: "rate-limited",
    });
    expect(sends).toEqual(["/v1/me/player"]);
    expect(tookMs, "the step does not sleep through the Retry-After").toBeLessThan(4_000);
  }, 60_000);

  it("on the harvest: one recently-played send, one counted call, no backoff", async () => {
    const { r, row, sends, tookMs } = await tickAlone((path) =>
      path === "/v1/me/player"
        ? Response.json({ is_playing: true, progress_ms: 5_000, item: rawTrack("t1"), device: { is_private_session: false } })
        : throttled(),
    );
    expect(r.detail?.steps[0]).toMatchObject({ outcome: "rate-limited", trigger: "backstop" });
    // "active": the probe saw a track playing (tick.ts syncStateFor), not "backoff".
    expect({ state: row.state, failures: row.failures, last_error: row.last_error, rp_calls: row.rp_calls }).toEqual({
      state: "active",
      failures: 0,
      last_error: "rate-limited",
      rp_calls: 1,
    });
    expect(sends).toEqual(["/v1/me/player", "/v1/me/player/recently-played"]);
    expect(tookMs).toBeLessThan(4_000);
  }, 60_000);
});
