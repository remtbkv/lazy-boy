// Lane 71757, lane 71739's finding 2: a step the tick abandons at its deadline keeps running
// (withDeadline races it, it does not stop it). Its release keeps the lease until the lease runs
// out, so an open tab's load cannot start a second harvest beside it, and the late step writes no
// probe over a newer one. Real app database, each user's store in memory, a Spotify scripted per
// bearer whose answers for A arrive after A's deadline.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta } from "@/lib/app-db";
import type { ProbeState } from "@/lib/harvest-policy";
import { mintUid, type Uid } from "@/lib/identity";
import { runOpenApp, runTick } from "@/lib/sync/tick";
import { freshAppDb, seedUser } from "./harness";
import { ZEN, memoryStepStore, stubCronSecrets, tickDeps, tickSpotify, type Script } from "./tick-harness";

const A: Uid = mintUid("aaaaaaaaaaaa");
const B: Uid = mintUid("bbbbbbbbbbbb");
const NOW = Date.UTC(2026, 9, 16, 18, 0);
const MIN = 60_000;
const STEP_MS = 3_000;
const LATE_MS = 5_000;

let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
let stores: { [k: string]: ReturnType<typeof memoryStepStore> };

const recent = (uid: string) => [
  { trackId: `${uid}-t2`, playedAt: "2026-10-16T17:58:00.000Z" },
  { trackId: `${uid}-t1`, playedAt: "2026-10-16T17:55:00.000Z" },
];
const healthy = (uid: string): Script => ({ player: { trackId: `${uid}-now`, isPlaying: true, progressMs: 5_000 }, recent: recent(uid) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The scripted Spotify, with A's answers on `path` held back `LATE_MS`, past A's deadline. */
function install(path: string) {
  const spotify = tickSpotify({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) });
  const inner = spotify.fetch.getMockImplementation()!;
  const slow = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname === path && new Headers(init?.headers).get("authorization") === `Bearer at-${A}`) await sleep(LATE_MS);
    return inner(input, init);
  };
  vi.stubGlobal("fetch", vi.fn(slow));
  return spotify;
}

async function row(uid: string) {
  return (await q("SELECT * FROM sync_state WHERE uid = :u", { u: uid }))[0];
}

/** What another step wrote while A's abandoned one ran on: a stopped player and a booked tail retry. */
const newer: ProbeState = { v: 1, track: `${A}-x8`, progressMs: 0, at: NOW + 1_000, stoppedAt: NOW + 1_000, changes: 0, tail: false, retryAt: NOW + 6 * MIN };

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  await seedUser(db.raw(), { uid: A, status: "active" });
  await seedUser(db.raw(), { uid: B, status: "active", admin: true });
  for (const u of [A, B]) await q("INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (:u, 'v1.x', 0, 0)", { u });
  stores = { [A]: memoryStepStore(A), [B]: memoryStepStore(B) };
  // A was playing another track: this tick's probe sees a change, so the harvest clears it.
  stores[A].probe = { v: 1, track: `${A}-old`, progressMs: 0, at: NOW - MIN, stoppedAt: null, changes: 0, tail: false, retryAt: null };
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

describe("lane 71757 (71739 finding 2): a timed-out step keeps its lease and writes no late probe", { timeout: 40_000 }, () => {
  it("the timeout's release backs A off and keeps the lease: a tab's load hears busy until it runs out, one recently-played call in all", async () => {
    const spotify = install("/v1/me/player/recently-played");
    const r = await runTick(tickDeps({ now: () => NOW, stores, config: { stepMs: STEP_MS } }).deps, ZEN);
    expect((r.detail!.steps as { uid: string; outcome: string }[]).find((s) => s.uid === A)?.outcome).toBe("timeout");
    expect(await row(A)).toMatchObject({ state: "backoff", last_error: "timeout", failures: 1, lease_owner: expect.any(String), lease_until: NOW + 50_000 });
    // B's release is untouched by the rule.
    expect(await row(B)).toMatchObject({ lease_owner: null, last_error: null });

    // A's tab loads while the abandoned step still waits on Spotify.
    expect(await runOpenApp(tickDeps({ now: () => NOW + 1_000, stores }).deps, { uid: A, load: true })).toEqual({ ran: false, reason: "busy" });
    await sleep(LATE_MS + 300);
    const harvests = () => spotify.calls.filter((c) => c.bearer === `at-${A}` && c.path === "/v1/me/player/recently-played").length;
    expect(harvests()).toBe(1);
    expect(stores[A].plays.size).toBe(2);

    // Once the lease has run out the tab's load runs.
    expect(await runOpenApp(tickDeps({ now: () => NOW + 51_000, stores }).deps, { uid: A, load: true })).toMatchObject({ ran: true, outcome: "ok" });
    expect(await row(A)).toMatchObject({ lease_owner: null, state: "active", failures: 0 });
  });

  it("a harvest that lands after the deadline records its plays and writes no probe over a newer one", async () => {
    install("/v1/me/player/recently-played");
    await runTick(tickDeps({ now: () => NOW, stores, config: { stepMs: STEP_MS } }).deps, ZEN);
    // The probe this tick wrote before the harvest: the change it is about to clear.
    expect(stores[A].probe).toMatchObject({ track: `${A}-now`, changes: 1 });
    stores[A].probe = newer;
    await sleep(LATE_MS + 300);
    expect(stores[A].plays.size).toBe(2);
    expect(stores[A].probe).toEqual(newer);
  });

  it("a probe answer that arrives after the deadline is not written over a newer one", async () => {
    install("/v1/me/player");
    const r = await runTick(tickDeps({ now: () => NOW, stores, config: { stepMs: STEP_MS } }).deps, ZEN);
    expect((r.detail!.steps as { uid: string; outcome: string }[]).find((s) => s.uid === A)?.outcome).toBe("timeout");
    stores[A].probe = newer;
    await sleep(LATE_MS + 300);
    expect(stores[A].probe).toEqual(newer);
  });
});
