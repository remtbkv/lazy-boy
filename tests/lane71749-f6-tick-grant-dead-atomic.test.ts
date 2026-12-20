// Lane 71749, finding 71736 F6 (first half): the two-or-more rule counts `invalid-grant` events,
// and the tick wrote the status move and the event as two statements. When the second failed, the
// user was stopped (needs_reconnect) but uncounted; with exactly two users hit, the other one
// passed both the confirmation's count and the daily ±24 h check and was deleted on day 4. The
// tick now stops a user through markGrantDead, the request path's one batch (status by
// compare-and-set, the event and the queue marker together), so a stopped user is always counted.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta } from "@/lib/app-db";
import { runPhase4aChores } from "@/lib/daily-4a";
import { mintUid, type Uid } from "@/lib/identity";
import { appQueue, runTick } from "@/lib/sync/tick";
import { RefreshError } from "@/lib/token-core";
import { freshAppDb, seedUser } from "./isolation/harness";
import { ZEN, memoryStepStore, stubCronSecrets, tickDeps, tickSpotify, tokenSource } from "./isolation/tick-harness";

const R: Uid = mintUid("rrrrrrrrrrrr"); // the admin
const X: Uid = mintUid("xxxxxxxxxxxx");
const Y: Uid = mintUid("yyyyyyyyyyyy");
const NOW = Date.UTC(2026, 11, 19, 6, 0);
const NOW_S = Math.floor(NOW / 1000);
const MIN = 60_000;
const DAY = 86_400_000;

let db: ReturnType<typeof freshAppDb>;
let stores: Record<string, ReturnType<typeof memoryStepStore>>;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
const statusOf = async (uid: string) => (await q("SELECT status FROM users WHERE uid = :u", { u: uid }))[0].status;
const events = async (uid: string) => Number((await q("SELECT count(*) AS n FROM events WHERE uid = :u AND code = 'invalid-grant'", { u: uid }))[0].n);
const healthy = (uid: string) => ({ player: { trackId: `${uid}-now`, isPlaying: true, progressMs: 5_000 }, recent: [] });
const dead = () => {
  throw new RefreshError(true, "invalid_grant");
};

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  for (const u of [R, X, Y]) {
    await seedUser(db.raw(), { uid: u, status: "active", admin: u === R });
    await q("INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (:u, 'v1.x', 0, :g)", { u, g: NOW_S - 10 * 86_400 });
  }
  stores = { [R]: memoryStepStore(R), [X]: memoryStepStore(X), [Y]: memoryStepStore(Y) };
  vi.stubGlobal("fetch", tickSpotify({ [`at-${R}`]: healthy(R), [`at-${X}`]: healthy(X), [`at-${Y}`]: healthy(Y) }).fetch);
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

/** The queue with the single `invalid-grant` event insert failing, as a store write can. */
function eventInsertFails(failFor: Uid) {
  return {
    ...appQueue,
    recordAppEvent: async (...a: Parameters<typeof appQueue.recordAppEvent>) => {
      if (a[0] === "invalid-grant" && a[1] === failFor) throw new Error("store write failed");
      return appQueue.recordAppEvent(...a);
    },
  };
}

describe("71736 F6: a user the tick stops is always counted", () => {
  it("the stop and its event land together through markGrantDead", async () => {
    const { deps } = tickDeps({ now: () => NOW, stores, queue: eventInsertFails(Y), tokenFor: tokenSource({ [Y]: dead }) });
    await runTick(deps, ZEN);
    // Lane 71808: the verdict follows at once (a friend's young grant: revoked).
    expect(await statusOf(Y)).toBe("revoked");
    expect(await events(Y)).toBe(1);
    expect((await q("SELECT last_error FROM sync_state WHERE uid = :u", { u: Y }))[0].last_error).toBe("invalid_grant");
  });

  it("two users hit: the one whose event the tick would have lost still holds the other's day 4", async () => {
    vi.stubEnv("SIGNUPS", "invite");
    let t = NOW;
    const deps = (tokens: Record<string, () => never>) => tickDeps({ now: () => t, stores, queue: eventInsertFails(Y), tokenFor: tokenSource(tokens) }).deps;
    // X fails and is confirmed revoked; Y fails an hour later inside the 24 h window.
    await runTick(deps({ [X]: dead }), ZEN);
    t = NOW + 11 * MIN;
    await runTick(deps({ [X]: dead }), ZEN);
    expect(await statusOf(X)).toBe("revoked");
    t = NOW + 60 * MIN;
    await runTick(deps({ [X]: dead, [Y]: dead }), ZEN);
    expect(await statusOf(Y)).toBe("needs_reconnect");
    const deleted: string[] = [];
    const out = await runPhase4aChores({
      now: () => NOW + 3 * DAY + 60 * MIN,
      deleteAccount: async (uid) => (deleted.push(uid), { kind: "done" }),
      withdrawInvite: async () => ({ kind: "done" }),
      purgeDeparted: async () => {},
      reenableJobs: async () => "skipped",
    });
    expect(deleted).toEqual([]);
    expect(out.deletions).toContain("held:app-wide");
    expect(await statusOf(X)).toBe("needs_reconnect");
  });
});
