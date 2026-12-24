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
  vi.stubEnv("SIGNUPS", "invite"); // under owner every ping stamps off (lane 72748)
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

describe("Vercel's stamp (app_meta friends_linking)", () => {
  const ping = (now: number) => liveTickDeps().queue.stampTick(now, 45_000, "zenbook");

  it("each ping stamps the switch as this deployment has it: on:<ms>, or off:<ms> from when it went off", async () => {
    vi.stubEnv("FRIENDS_LINKING", "on");
    await ping(T0);
    expect(await getAppMeta("friends_linking")).toBe(`on:${T0}`);
    vi.stubEnv("FRIENDS_LINKING", "off");
    await ping(T0 + 1_000);
    expect(await getAppMeta("friends_linking")).toBe(`off:${T0 + 1_000}`);
    await ping(T0 + 90_000);
    expect(await getAppMeta("friends_linking")).toBe(`off:${T0 + 1_000}`);
  });

  // Lane 72730, review of 72716 nit 1: a deploy that turns the switch off overlaps the old
  // deployment, whose instances may still ping with it on.
  it("an on ping does not write over an off stamp under 5 minutes old (a deploy overlap)", async () => {
    vi.stubEnv("FRIENDS_LINKING", "off");
    await ping(T0);
    vi.stubEnv("FRIENDS_LINKING", "on");
    await ping(T0 + 30_000);
    await ping(T0 + 4 * 60_000);
    expect(await getAppMeta("friends_linking")).toBe(`off:${T0}`);
    await ping(T0 + 5 * 60_000 + 1_000);
    expect(await getAppMeta("friends_linking")).toBe(`on:${T0 + 5 * 60_000 + 1_000}`);
  });

  it("rewrites an on stamp only when it is over a minute old, an off one never", async () => {
    vi.stubEnv("FRIENDS_LINKING", "on");
    await ping(T0);
    await ping(T0 + 30_000);
    expect(await getAppMeta("friends_linking")).toBe(`on:${T0}`);
    await ping(T0 + 61_000);
    expect(await getAppMeta("friends_linking")).toBe(`on:${T0 + 61_000}`);
  });

  it("stamps in standby too, while the worker lives", async () => {
    await q("INSERT INTO app_meta (key, value) VALUES ('worker_at', :v)", { v: String(T0 - 20_000) });
    vi.stubEnv("FRIENDS_LINKING", "on");
    expect(await ping(T0)).toBe(true);
    expect(await getAppMeta("tick_at")).toBeNull(); // standby: no tick stamp
    expect(await getAppMeta("friends_linking")).toBe(`on:${T0}`);
  });
});

describe("the Zenbook worker", () => {
  const MIN = 60_000;
  function worker(lease: { friendsLinking?: boolean }, delivered: string[]) {
    const at = { clock: T0 };
    const fake = fakeLease(() => at.clock, { signups: "invite", ...lease });
    const client = new LeaseClient({ url: "https://v.example/api/cron/lease", secret: "s".repeat(32), fetch: fake.fetch, now: () => at.clock });
    const net = new WorkerNet(() => client.lastFailAt);
    const s = { [A]: memoryStepStore(A), [B]: memoryStepStore(B) };
    const w = new TickWorker({
      lease: client,
      net,
      probeSpotify: async () => true,
      log: () => {},
      deps: (after, signups) => ({
        ...workerTickDeps({ tokenFor: tokenSource({}), net, after, signups, storeFor: (u) => s[u.uid].store, budgetMode: async () => "normal", now: () => at.clock }),
        deliverHeld: async (uid) => {
          delivered.push(uid);
        },
      }),
    });
    return { w, at, leases: fake.asked };
  }
  const stamp = (v: string) => q("INSERT INTO app_meta (key, value) VALUES ('friends_linking', :v)", { v });

  it.each([true, false, undefined])("delivers while Vercel's stamp is fresh and on, whatever the lease names (%s)", async (leaseSays) => {
    vi.stubEnv("FRIENDS_LINKING", "off"); // the Zenbook's own environment never decides
    await stamp(`on:${T0 - 30_000}`);
    const delivered: string[] = [];
    expect(await worker({ friendsLinking: leaseSays }, delivered).w.once()).toMatchObject({ ran: true });
    expect(delivered.length).toBeGreaterThan(0);
  }, 30_000);

  it.each([
    ["off", "off"],
    ["no stamp (a deployment before lane 72716)", null],
    ["an on stamp 11 minutes old (no deployment refreshes it)", `on:${T0 - 11 * MIN}`],
    ["an on stamp 10 minutes ahead", `on:${T0 + 10 * MIN}`],
    ["an off stamp", `off:${T0 - MIN}`],
  ])("delivers nothing with %s, even when the lease says on", async (_, v) => {
    vi.stubEnv("FRIENDS_LINKING", "on");
    if (v !== null) await stamp(v);
    const delivered: string[] = [];
    expect(await worker({ friendsLinking: true }, delivered).w.once()).toMatchObject({ ran: true });
    expect(delivered).toEqual([]);
  }, 30_000);

  // Lane 72730, review of 72716 nit 2: Vercel stamps by its clock, the worker reads by the Zenbook's.
  it.each([30_000, 2 * MIN, 4 * MIN])("delivers with a fresh stamp %i ms ahead of a Zenbook clock that runs behind", async (ahead) => {
    await stamp(`on:${T0 + ahead}`);
    const delivered: string[] = [];
    expect(await worker({ friendsLinking: true }, delivered).w.once()).toMatchObject({ ran: true });
    expect(delivered.length).toBeGreaterThan(0);
  }, 30_000);

  it("learns a switch turned off, and on again, at its next tick after a ping, with no lease call", async () => {
    const delivered: string[] = [];
    const { w, at, leases } = worker({ friendsLinking: true }, delivered);
    const ping = (now: number) => liveTickDeps().queue.stampTick(now, 45_000, "zenbook");
    vi.stubEnv("FRIENDS_LINKING", "on");
    await ping(T0 - MIN); // the worker is not yet alive, so this ping stamps tick_at: a minute back, outside the 45 s window
    expect(await w.once()).toMatchObject({ ran: true });
    expect(delivered.length).toBeGreaterThan(0);
    const leased = leases.length;

    vi.stubEnv("FRIENDS_LINKING", "off");
    await ping(T0 + 9 * MIN);
    delivered.length = 0;
    at.clock = T0 + 10 * MIN;
    expect(await w.once()).toMatchObject({ ran: true, codes: expect.objectContaining({ ok: expect.any(Number) }) });
    expect(delivered).toEqual([]);

    vi.stubEnv("FRIENDS_LINKING", "on");
    await ping(T0 + 19 * MIN);
    at.clock = T0 + 20 * MIN;
    expect(await w.once()).toMatchObject({ ran: true });
    expect(delivered.length).toBeGreaterThan(0);
    expect(leases.length).toBe(leased);
  }, 30_000);
});
