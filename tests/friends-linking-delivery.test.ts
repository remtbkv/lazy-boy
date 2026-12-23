// docs/FRIENDS.md §10: with FRIENDS_LINKING off, no held song is delivered, by Vercel's tick or by the
// Zenbook worker, and held songs stay held. Vercel's step reads the switch from its own environment
// (tick-deps.ts); the worker takes it from the lease reply, as it takes SIGNUPS, never from the
// Zenbook's tick.env. Built on lane 71798-1's harness (tests/lane71758-71798-f1-...).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta } from "@/lib/app-db";
import { mintUid, type Uid } from "@/lib/identity";
import { runTick } from "@/lib/sync/tick";
import { liveTickDeps } from "@/lib/sync/tick-deps";
import { workerTickDeps } from "../ops/zenbook-tick/deps";
import { fakeLease } from "../ops/zenbook-tick/dry-run";
import { LeaseClient } from "../ops/zenbook-tick/lease-client";
import { WorkerNet } from "../ops/zenbook-tick/net-watch";
import { TickWorker } from "../ops/zenbook-tick/worker";
import { freshAppDb, seedUser } from "./isolation/harness";
import { memoryStepStore, stubCronSecrets, tickDeps, tickSpotify, tokenSource, ZEN, type Script } from "./isolation/tick-harness";

const A: Uid = mintUid("aaaaaaaaaaaa");
const B: Uid = mintUid("bbbbbbbbbbbb");
const T0 = Date.UTC(2026, 11, 19, 8, 0);
let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
const playing = (uid: string): Script => ({ player: { trackId: `${uid}-now`, isPlaying: true, progressMs: 5_000 }, recent: [] });

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  await seedUser(db.raw(), { uid: A, status: "active", admin: true });
  await seedUser(db.raw(), { uid: B, status: "active" });
  for (const u of [A, B]) await q("INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (:u, 'v1.x', 0, 0)", { u });
  vi.stubGlobal("fetch", tickSpotify({ [`at-${A}`]: playing(A), [`at-${B}`]: playing(B) }).fetch);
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

describe("Vercel's step", () => {
  it("liveTickDeps carries FRIENDS_LINKING from the environment, off unless exactly on", () => {
    vi.stubEnv("FRIENDS_LINKING", "on");
    expect(liveTickDeps().config.friendsLinking).toBe(true);
    vi.stubEnv("FRIENDS_LINKING", "off");
    expect(liveTickDeps().config.friendsLinking).toBe(false);
  });

  it.each([true, false])("delivers held songs only with the switch on (on: %s)", async (on) => {
    const delivered: string[] = [];
    const { deps } = tickDeps({ now: () => T0, stores: { [A]: memoryStepStore(A), [B]: memoryStepStore(B) }, config: { signups: "invite", friendsLinking: on } });
    deps.deliverHeld = async (uid) => {
      delivered.push(uid);
    };
    await runTick(deps, ZEN);
    expect(delivered.length > 0).toBe(on);
  }, 30_000);
});

describe("the Zenbook worker", () => {
  function worker(friendsLinking: boolean | undefined, delivered: string[]) {
    const clock = T0;
    const lease = new LeaseClient({
      url: "https://v.example/api/cron/lease",
      secret: "s".repeat(32),
      fetch: fakeLease(() => clock, { signups: "invite", friendsLinking }).fetch,
      now: () => clock,
    });
    const net = new WorkerNet(() => lease.lastFailAt);
    const s = { [A]: memoryStepStore(A), [B]: memoryStepStore(B) };
    return new TickWorker({
      lease,
      net,
      probeSpotify: async () => true,
      log: () => {},
      deps: (after, signups, linking) => ({
        ...workerTickDeps({ tokenFor: tokenSource({}), net, after, signups, friendsLinking: linking, storeFor: (u) => s[u.uid].store, budgetMode: async () => "normal", now: () => clock }),
        deliverHeld: async (uid) => {
          delivered.push(uid);
        },
      }),
    });
  }

  it("delivers when the lease says friendsLinking is on", async () => {
    vi.stubEnv("FRIENDS_LINKING", "off"); // the Zenbook's own environment never decides
    const delivered: string[] = [];
    expect(await worker(true, delivered).once()).toMatchObject({ ran: true });
    expect(delivered.length).toBeGreaterThan(0);
  }, 30_000);

  it.each([false, undefined])("delivers nothing when the lease names friendsLinking as %s (undefined: an older deployment names none)", async (v) => {
    vi.stubEnv("FRIENDS_LINKING", "on");
    const delivered: string[] = [];
    expect(await worker(v, delivered).once()).toMatchObject({ ran: true });
    expect(delivered).toEqual([]);
  }, 30_000);
});
