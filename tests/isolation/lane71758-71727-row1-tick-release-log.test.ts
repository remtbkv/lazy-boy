// Lane 71758 (continued by 71830), lane 71727 row 1: /privacy says "Errors the server runs into are
// logged by page and message, with no account's ID." A failed lease release printed the friend's uid
// (tick.ts `[tick] release ${s.user.uid}`), and with the Zenbook worker on, that line also lands in
// the Zenbook's journal. The line keeps the error, names the admin's uid only (the rule
// logStoreFailure keeps, lane 71784 F4), and masks a friend's uid out of the error text (a
// database host holds it).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as appDb from "@/lib/app-db";
import { getAppMeta } from "@/lib/app-db";
import { mintUid, type Uid } from "@/lib/identity";
import { runTick, type TickDeps } from "@/lib/sync/tick";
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

/** The app database's queue, with every lease release refused by a store error naming the user's
 *  database host, as a Turso network error can. */
const refusingRelease = (): TickDeps["queue"] =>
  ({
    ...appDb,
    releaseLease: async (uid: Uid) => {
      throw new Error(`HTTP 502 from https://lb-u-${uid}-rem.turso.io: release-boom`);
    },
  }) as TickDeps["queue"];

describe("71727 row 1: a failed lease release logs no friend's uid", () => {
  it("the friend's release line keeps the error and names no uid; the admin's names his", async () => {
    const { deps } = tickDeps({ now: () => NOW, stores, queue: refusingRelease() });
    await runTick(deps, ZEN);
    const lines = logged().filter((l) => l.includes("release-boom"));
    console.log(`71727-1 release lines=${JSON.stringify(lines)}`);
    expect(lines, "one release line per user").toHaveLength(2);
    const friend = lines.filter((l) => !l.includes(B));
    expect(friend, "the friend's line").toHaveLength(1);
    expect(friend[0]).toMatch(/^\[tick\] release: /);
    expect(friend[0]).toContain("lb-u-<uid>-rem.turso.io");
    expect(logged().filter((l) => l.includes(A)), "no log line names the friend").toEqual([]);
    expect(lines.some((l) => l.startsWith(`[tick] release ${B}: `)), "the admin's line names him").toBe(true);
  }, 30_000);
});
