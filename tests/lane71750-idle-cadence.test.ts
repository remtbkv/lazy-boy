// Lane 71750, 71735 row 6 (finding 4), pending Rem (71735 For Rem 3): every active user was probed
// every 2 minutes whether or not anything played, 720 /me/player calls a day each. Now a user idle
// for 30 minutes (syncStateFor) is probed every 5. Known answers for nextDue, a day of probes from
// the pure functions, and the tick's release over the real app database.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta } from "@/lib/app-db";
import {
  EARLY_MS,
  IDLE_PROBE_EVERY_MS,
  PROBE_EVERY_MS,
  nextDue,
  observe,
  syncStateFor,
  uidPhase,
  type PlayerObservation,
  type ProbeState,
} from "@/lib/harvest-policy";
import { mintUid, type Uid } from "@/lib/identity";
import { runTick } from "@/lib/sync/tick";
import { freshAppDb, seedUser } from "./isolation/harness";
import { ZEN, memoryStepStore, stubCronSecrets, tickDeps, tickSpotify } from "./isolation/tick-harness";

const MIN = 60_000;
const T0 = Date.UTC(2026, 9, 16, 18, 0);

describe("nextDue with the idle cadence", () => {
  const A = "aaaaaaaaaaaa";
  it("5 minutes after the due time served; the 2-minute default unchanged", () => {
    expect(IDLE_PROBE_EVERY_MS).toBe(5 * MIN);
    expect(nextDue(A, T0, T0, IDLE_PROBE_EVERY_MS)).toBe(T0 + 5 * MIN);
    expect(nextDue(A, T0, T0 + 20_000, IDLE_PROBE_EVERY_MS)).toBe(T0 + 5 * MIN);
    expect(nextDue(A, T0, T0)).toBe(T0 + PROBE_EVERY_MS);
    expect(nextDue(A, T0, T0, PROBE_EVERY_MS)).toBe(T0 + 2 * MIN);
  });

  it("a user who fell behind rejoins at their phase, more than 4.5 minutes out when idle", () => {
    const late = T0 + 60 * MIN;
    const due = nextDue(A, T0, late, IDLE_PROBE_EVERY_MS);
    expect(due - late).toBeGreaterThan(IDLE_PROBE_EVERY_MS - EARLY_MS);
    expect(due - late).toBeLessThanOrEqual(IDLE_PROBE_EVERY_MS - EARLY_MS + PROBE_EVERY_MS);
    expect(((due % PROBE_EVERY_MS) + PROBE_EVERY_MS) % PROBE_EVERY_MS).toBe(uidPhase(A));
  });
});

describe("a day of probes (the tick's rule over the pure functions)", () => {
  /** Probes for one user playing `playMin` minutes from minute 60, a tick a minute for 24 hours. */
  function probesInADay(uid: string, playMin: number, idleCadence: boolean): number {
    let probe: ProbeState | null = null;
    let due = T0;
    let n = 0;
    for (let t = 0; t < 24 * 60; t++) {
      const now = T0 + t * MIN;
      if (now < due - EARLY_MS) continue;
      n++;
      const playing = t >= 60 && t < 60 + playMin;
      const obs: PlayerObservation = { trackId: `s${Math.floor(t / 3.5)}`, isPlaying: playing, progressMs: 0 };
      probe = observe(probe, obs, now).next;
      const idle = syncStateFor(probe, now) === "idle";
      due = nextDue(uid, due, now, idleCadence && idle ? IDLE_PROBE_EVERY_MS : PROBE_EVERY_MS);
    }
    return n;
  }

  it("six users at 8 playing and 16 idle hours: 2,706 probes a day, was 4,320", () => {
    const uids = ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc", "dddddddddddd", "eeeeeeeeeeee", "ffffffffffff"];
    const before = uids.reduce((s, u) => s + probesInADay(u, 8 * 60, false), 0);
    const after = uids.reduce((s, u) => s + probesInADay(u, 8 * 60, true), 0);
    expect(before).toBe(4320);
    // 71735's 6 × (240 + 192) = 2,592 left out the 30 minutes at 2 minutes after each stop. Here
    // each user's day: 15 probes in the first 30 minutes (the first probe's stop counts as recent),
    // 6 in the next idle 30, 240 playing, 15 in the 30 after the stop, then 870 idle minutes at 5:
    // 450 to 451 a user.
    expect(after).toBe(2706);
  });
});

describe("the tick's release", () => {
  const A: Uid = mintUid("aaaaaaaaaaaa");
  const B: Uid = mintUid("bbbbbbbbbbbb");
  const NOW = T0;
  let db: ReturnType<typeof freshAppDb>;
  const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
  let stores: Record<string, ReturnType<typeof memoryStepStore>>;

  beforeEach(async () => {
    db = freshAppDb();
    await getAppMeta("schema_version");
    await seedUser(db.raw(), { uid: A, status: "active" });
    await seedUser(db.raw(), { uid: B, status: "active", admin: true });
    for (const u of [A, B]) await q("INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (:u, 'v1.x', 0, 0)", { u });
    stores = { [A]: memoryStepStore(A), [B]: memoryStepStore(B) };
    stubCronSecrets();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    db.close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("a user stopped over 30 minutes is due 5 minutes on; a playing user 2", async () => {
    // A's probe last saw playback stop 40 minutes ago; B is playing.
    stores[A].probe = { v: 1, track: "x", progressMs: 0, at: NOW - 40 * MIN, stoppedAt: NOW - 40 * MIN, changes: 0, tail: false, retryAt: null };
    const recent = [{ trackId: "t1", playedAt: "2026-10-16T17:00:00.000Z" }];
    vi.stubGlobal(
      "fetch",
      tickSpotify({
        [`at-${A}`]: { player: { trackId: "x", isPlaying: false, progressMs: 0 }, recent },
        [`at-${B}`]: { player: { trackId: "y", isPlaying: true, progressMs: 5_000 }, recent },
      }).fetch,
    );
    await runTick(tickDeps({ now: () => NOW, stores }).deps, ZEN);
    const row = async (u: string) => (await q("SELECT state, next_probe_at FROM sync_state WHERE uid = :u", { u }))[0];
    // The claim's first step: due now, so both rejoin at their phase, A on the idle distance.
    const a = await row(A);
    const b = await row(B);
    expect(a.state).toBe("idle");
    expect(b.state).toBe("active");
    expect(Number(a.next_probe_at) - NOW).toBeGreaterThan(IDLE_PROBE_EVERY_MS - EARLY_MS);
    expect(Number(b.next_probe_at) - NOW).toBeLessThanOrEqual(PROBE_EVERY_MS + 3 * EARLY_MS);
    // The next step from A's due time: exactly 5 minutes on.
    const due = Number(a.next_probe_at);
    await runTick(tickDeps({ now: () => due, stores }).deps, ZEN);
    expect(Number((await row(A)).next_probe_at)).toBe(due + IDLE_PROBE_EVERY_MS);
  });
});
