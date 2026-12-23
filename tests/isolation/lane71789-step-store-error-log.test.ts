// Lane 71789, finding 71784 F4: a step's store error reaches the server log with its message. Each
// store failure used to become the code "store-error" with the exception dropped, so a friend
// database Turso refuses (an argument a statement does not name, a schema behind) backed off to
// hourly with nothing anywhere saying why. The uid is named for the admin's step only: a friend's
// failed harvest would say when they listened (the rule tick.ts zenbookSteps keeps).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta } from "@/lib/app-db";
import { mintUid, type Uid } from "@/lib/identity";
import { runTick } from "@/lib/sync/tick";
import { freshAppDb, seedUser } from "./harness";
import { ZEN, memoryStepStore, stubCronSecrets, tickDeps, tickSpotify, type Script } from "./tick-harness";

const A: Uid = mintUid("aaaaaaaaaaaa"); // a friend
const B: Uid = mintUid("bbbbbbbbbbbb"); // the admin
const NOW = Date.UTC(2026, 9, 16, 18, 0);
let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
let stores: { [k: string]: ReturnType<typeof memoryStepStore> };
let errors: ReturnType<typeof vi.spyOn>;
const logged = (): string[] => errors.mock.calls.map((c: unknown[]) => c.map(String).join(" "));

const healthy = (uid: string): Script => ({
  player: { trackId: `${uid}-now`, isPlaying: true, progressMs: 5_000 },
  recent: [{ trackId: `${uid}-t1`, playedAt: "2026-10-16T17:55:00.000Z" }],
});

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  await seedUser(db.raw(), { uid: A, status: "active" });
  await seedUser(db.raw(), { uid: B, status: "active", admin: true });
  for (const u of [A, B]) await q("INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (:u, 'v1.x', 0, 0)", { u });
  stores = { [A]: memoryStepStore(A), [B]: memoryStepStore(B) };
  stubCronSecrets();
  vi.stubGlobal("fetch", tickSpotify({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) }).fetch);
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  db.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const row = async (uid: string) => (await q("SELECT state, last_error FROM sync_state WHERE uid = :u", { u: uid }))[0];

describe("71784 F4: a step's store error is logged", () => {
  it("the admin's failed harvest: the store's message and his uid", async () => {
    stores[B].store.recordHarvest = async () => {
      throw new Error("SQLITE_ERROR: no such column: listened_ms");
    };
    const { deps } = tickDeps({ now: () => NOW, stores });
    await runTick(deps, ZEN);
    expect(await row(B)).toEqual({ state: "backoff", last_error: "store-error" });
    const line = logged().find((l) => l.includes("no such column"));
    expect(line, "the store's error message reaches the server log").toBeDefined();
    expect(line).toContain(B);
  }, 30_000);

  it("a friend's failed harvest: the store's message, and their uid nowhere in it", async () => {
    // A network error can carry the database's host, which holds the uid (lb-u-<uid>).
    stores[A].store.recordHarvest = async () => {
      throw new Error(`SQLITE_ERROR: no such column: listened_ms (https://lb-u-${A}-rem.turso.io)`);
    };
    const { deps } = tickDeps({ now: () => NOW, stores });
    await runTick(deps, ZEN);
    expect(await row(A)).toEqual({ state: "backoff", last_error: "store-error" });
    const line = logged().find((l) => l.includes("no such column"));
    expect(line).toBeDefined();
    expect(line).not.toContain(A);
    expect(logged().filter((l) => l.includes(A)), "no log line names the friend").toEqual([]);
  }, 30_000);

  it("each stage: the probe's read and write, the brake's count", async () => {
    stores[B].store.readProbe = async () => {
      throw new Error("read refused: probe-read-boom");
    };
    stores[A].store.writeProbe = async () => {
      throw new Error("write refused: probe-write-boom");
    };
    const { deps } = tickDeps({ now: () => NOW, stores });
    await runTick(deps, ZEN);
    expect(await row(B)).toEqual({ state: "backoff", last_error: "store-error" });
    expect(await row(A)).toEqual({ state: "backoff", last_error: "store-error" });
    expect(logged().some((l) => l.includes("probe-read-boom"))).toBe(true);
    expect(logged().some((l) => l.includes("probe-write-boom"))).toBe(true);

    // The count, on the app database (no queue row would refuse it the same way).
    errors.mockClear();
    const later = NOW + 3 * 3_600_000;
    const { deps: d2 } = tickDeps({
      now: () => later,
      stores,
      queue: { ...deps.queue, countRpCall: async () => Promise.reject(new Error("count refused: rp-count-boom")) },
    });
    stores[B].store.readProbe = async () => null;
    stores[A].store.writeProbe = async () => {};
    await runTick(d2, ZEN);
    expect(logged().filter((l) => l.includes("rp-count-boom")).length).toBe(2);
  }, 30_000);

  it("a user database that refuses to open, and the tick's stamp and claim", async () => {
    const { deps } = tickDeps({
      now: () => NOW,
      stores,
      storeFor: (u) => {
        if (u.uid === A) throw new Error(`owner mismatch: open-boom lb-u-${A}`);
        return stores[u.uid].store;
      },
    });
    await runTick(deps, ZEN);
    expect(await row(A)).toEqual({ state: "backoff", last_error: "store-error" });
    expect(logged().some((l) => l.includes("open-boom"))).toBe(true);
    expect(logged().filter((l) => l.includes(A))).toEqual([]);

    errors.mockClear();
    const stampDown = tickDeps({ now: () => NOW + 3_600_000, stores, queue: { ...deps.queue, stampTick: async () => Promise.reject(new Error("stamp-boom")) } });
    expect((await runTick(stampDown.deps, ZEN)).body).toMatchObject({ skipped: "store" });
    expect(logged().some((l) => l.includes("stamp-boom"))).toBe(true);

    errors.mockClear();
    const claimDown = tickDeps({ now: () => NOW + 7_200_000, stores, queue: { ...deps.queue, claimDueUsers: async () => Promise.reject(new Error("claim-boom")) } });
    expect((await runTick(claimDown.deps, ZEN)).body).toMatchObject({ skipped: "store" });
    expect(logged().some((l) => l.includes("claim-boom"))).toBe(true);
  }, 30_000);
});
