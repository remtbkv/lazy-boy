// T4 (PLAN.md §6.4, §7.2, §7.8): the cron tick with two users. Real app database (the claim, the
// lease, the release), each user's store in memory, a Spotify scripted per bearer. Each user's
// calls carry only their own bearer and their plays land only in their own store; A failing in
// each way the plan names leaves B's outcome `ok`; and the reply arrives within 20 s even when one
// user's Spotify hangs.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { countRpCall as appQueueCount, getAppMeta } from "@/lib/app-db";
import { mintUid, type Uid } from "@/lib/identity";
import { PHASE3_TICK, runOpenApp, runTick } from "@/lib/sync/tick";
import { RefreshError } from "@/lib/token-core";
import { DecryptError } from "@/lib/token-crypto";
import { freshAppDb, seedUser } from "./harness";
import { ZEN, memoryStepStore, stubCronSecrets, tickDeps, tickSpotify, tokenSource, type Script } from "./tick-harness";

const A: Uid = mintUid("aaaaaaaaaaaa");
const B: Uid = mintUid("bbbbbbbbbbbb");
const NOW = Date.UTC(2026, 9, 16, 18, 0);
const MIN = 60_000;

let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
let stores: { [k: string]: ReturnType<typeof memoryStepStore> };

const playing = (trackId: string): Script["player"] => ({ trackId, isPlaying: true, progressMs: 5_000 });
const recent = (uid: string) => [
  { trackId: `${uid}-t2`, playedAt: "2026-10-16T17:58:00.000Z" },
  { trackId: `${uid}-t1`, playedAt: "2026-10-16T17:55:00.000Z" },
];
const healthy = (uid: string): Script => ({ player: playing(`${uid}-now`), recent: recent(uid) });

function install(scripts: Record<string, Script>) {
  const spotify = tickSpotify(scripts);
  vi.stubGlobal("fetch", spotify.fetch);
  return spotify;
}

async function row(uid: string) {
  return (await q("SELECT * FROM sync_state WHERE uid = :u", { u: uid }))[0];
}

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  await seedUser(db.raw(), { uid: A, status: "active" });
  await seedUser(db.raw(), { uid: B, status: "active", admin: true });
  // Token rows exist (the owner alarm reads the admin's); their tokens come from tokenSource.
  for (const u of [A, B]) await q("INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (:u, 'v1.x', 0, 0)", { u });
  stores = { [A]: memoryStepStore(A), [B]: memoryStepStore(B) };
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

describe("T4: two users, one tick", () => {
  it("each user's calls carry their own bearer, and each user's plays land in their own store", async () => {
    const spotify = install({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) });
    const { deps } = tickDeps({ now: () => NOW, stores });
    const r = await runTick(deps, ZEN);
    expect(r.status).toBe(200);
    expect(r.detail!.steps).toEqual(
      expect.arrayContaining([
        { uid: A, outcome: "ok", trigger: "backstop", added: 2 },
        { uid: B, outcome: "ok", trigger: "backstop", added: 2 },
      ]),
    );
    // Calls: one probe and one harvest per user, each with that user's bearer only.
    expect(spotify.calls.filter((c) => c.bearer === `at-${A}`).map((c) => c.path).sort()).toEqual(["/v1/me/player", "/v1/me/player/recently-played"]);
    expect(spotify.calls.filter((c) => c.bearer === `at-${B}`).map((c) => c.path).sort()).toEqual(["/v1/me/player", "/v1/me/player/recently-played"]);
    expect(spotify.calls.every((c) => c.bearer === `at-${A}` || c.bearer === `at-${B}`)).toBe(true);
    expect(stores[A].handed.every((id) => id.startsWith(`${A}-`))).toBe(true);
    expect(stores[B].handed.every((id) => id.startsWith(`${B}-`))).toBe(true);
    expect(stores[A].plays.size).toBe(2);
    expect(stores[B].plays.size).toBe(2);
    expect(stores[A].probe).toMatchObject({ track: `${A}-now`, stoppedAt: null });
    // Released: two minutes on (or onto the uid's phase), the harvest and the success stamped.
    for (const uid of [A, B]) {
      const s = await row(uid);
      expect(s).toMatchObject({ lease_owner: null, last_harvest_at: NOW, last_ok_at: NOW, failures: 0, state: "active" });
      expect(Number(s.next_probe_at) - NOW).toBeGreaterThan(90_000);
      expect(Number(s.next_probe_at) - NOW).toBeLessThanOrEqual(210_000);
    }
    // The brake counted each harvest, before it was made.
    expect((await q("SELECT uid, rp_calls, quota_day FROM sync_state ORDER BY uid")).map((x) => [x.rp_calls, x.quota_day])).toEqual([
      [1, "2026-10-16"],
      [1, "2026-10-16"],
    ]);
  });

  it("A's grant is dead: A stops with its blob kept and an event; B's outcome stays ok", async () => {
    install({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) });
    const dead = () => {
      throw new RefreshError(true, "invalid_grant");
    };
    const { deps } = tickDeps({ now: () => NOW, stores, tokenFor: tokenSource({ [A]: dead }) });
    const r = await runTick(deps, ZEN);
    const steps = r.detail!.steps as { uid: string; outcome: string }[];
    expect(steps.find((s) => s.uid === A)?.outcome).toBe("invalid-grant");
    expect(steps.find((s) => s.uid === B)?.outcome).toBe("ok");
    expect((await q("SELECT status FROM users WHERE uid = :u", { u: A }))[0].status).toBe("needs_reconnect");
    expect(await row(A)).toMatchObject({ last_error: "invalid_grant", lease_owner: null });
    expect(await q("SELECT uid, code FROM events")).toEqual([{ uid: A, code: "invalid-grant" }]);
    expect(stores[A].plays.size).toBe(0);
    expect(stores[B].plays.size).toBe(2);
  });

  // Lane 71808 removed the case "…and 10 minutes on, one confirming refresh brings A back when the
  // grant works again": there is no confirming refresh (Rem, Dec 19, 2:58 AM); a sign-in brings A back.
  it("…and no later tick asks for A's token again: no confirming refresh (lane 71808)", async () => {
    install({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) });
    let refreshes = 0;
    const tokenFor = tokenSource({
      [A]: () => {
        refreshes++;
        throw new RefreshError(true, "invalid_grant");
      },
    });
    let t = NOW;
    const { deps } = tickDeps({ now: () => t, stores, tokenFor });
    await runTick(deps, ZEN);
    for (const m of [11, 13, 15]) {
      t = NOW + m * MIN;
      await runTick(deps, ZEN);
    }
    expect(refreshes).toBe(1);
    expect(await row(A)).toMatchObject({ last_error: "invalid_grant" });
  });

  it("A and the admin both hit within 24 hours: an app-wide event, data kept", async () => {
    install({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) });
    const dead = () => {
      throw new RefreshError(true, "invalid_grant");
    };
    const { deps } = tickDeps({ now: () => NOW, stores, tokenFor: tokenSource({ [A]: dead, [B]: dead }) });
    await runTick(deps, ZEN);
    expect((await q("SELECT code FROM events WHERE code = 'grant-wide'")).length).toBe(1);
    expect((await q("SELECT status FROM users ORDER BY uid")).map((x) => x.status)).toEqual(["needs_reconnect", "needs_reconnect"]);
  });

  it("A has no token row: no Spotify call with anyone's bearer for A, A stays on the 2-minute cadence; B ok", async () => {
    const spotify = install({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) });
    const { deps } = tickDeps({ now: () => NOW, stores, tokenFor: tokenSource({ [A]: () => null }) });
    const r = await runTick(deps, ZEN);
    const steps = r.detail!.steps as { uid: string; outcome: string }[];
    expect(steps.find((s) => s.uid === A)?.outcome).toBe("no-token");
    expect(steps.find((s) => s.uid === B)?.outcome).toBe("ok");
    expect(spotify.calls.every((c) => c.bearer === `at-${B}`)).toBe(true);
    expect(await row(A)).toMatchObject({ state: "idle", failures: 0, last_error: "no-token", next_probe_at: NOW + 2 * MIN });
  });

  it("Spotify fails A with a 5xx: A backs off alone; B's outcome stays ok", async () => {
    install({ [`at-${A}`]: { player: playing(`${A}-now`), recent: 502 }, [`at-${B}`]: healthy(B) });
    const { deps } = tickDeps({ now: () => NOW, stores });
    const r = await runTick(deps, ZEN);
    const steps = r.detail!.steps as { uid: string; outcome: string }[];
    expect(steps.find((s) => s.uid === A)?.outcome).toBe("spotify-error");
    expect(steps.find((s) => s.uid === B)?.outcome).toBe("ok");
    expect(await row(A)).toMatchObject({ state: "backoff", failures: 1, last_error: "spotify-error", next_probe_at: NOW + 2 * MIN });
    expect(await row(B)).toMatchObject({ state: "active", failures: 0 });
  });

  it("A's probe keeps failing with a 5xx for 4 hours of listening: A backs off, and A is still harvested once a backstop (§7.4)", async () => {
    // Today's route swallowed a failed player check and harvested on the hourly backstop. A
    // friend has no recorder: a probe that stops every harvest loses each play past the last 50.
    const spotify = install({ [`at-${A}`]: { player: 502, recent: recent(A) }, [`at-${B}`]: healthy(B) });
    const at: number[] = [];
    for (let m = 0; m <= 240; m++) {
      const before = spotify.calls.filter((c) => c.bearer === `at-${A}` && c.path.endsWith("/recently-played")).length;
      await runTick(tickDeps({ now: () => NOW + m * MIN, stores }).deps, ZEN);
      if (spotify.calls.filter((c) => c.bearer === `at-${A}` && c.path.endsWith("/recently-played")).length > before) at.push(m);
    }
    expect(at[0]).toBe(0);
    const gaps = at.slice(1).map((m, i) => m - at[i]);
    // The backstop's period, plus a tick: an hour in Phase 3, two hours from Phase 4a (ac73d2b).
    expect(Math.max(240 - at[at.length - 1], ...gaps)).toBeLessThanOrEqual(PHASE3_TICK.backstopMs / MIN + 2);
    expect(await row(A)).toMatchObject({ state: "backoff", last_error: "spotify-error" });
    expect(stores[A].plays.size).toBe(2);
  }, 60_000);

  it("A's token does not decrypt: nothing about A is written, the lease lapses; B ok", async () => {
    install({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) });
    const bad = () => {
      throw new DecryptError("bad tag");
    };
    const { deps } = tickDeps({ now: () => NOW, stores, tokenFor: tokenSource({ [A]: bad }) });
    const before = await row(A);
    const r = await runTick(deps, ZEN);
    const steps = r.detail!.steps as { uid: string; outcome: string }[];
    expect(steps.find((s) => s.uid === A)?.outcome).toBe("decrypt");
    expect(steps.find((s) => s.uid === B)?.outcome).toBe("ok");
    const after = await row(A);
    expect(after).toMatchObject({ lease_owner: expect.any(String), failures: 0, last_error: null, state: "idle" });
    expect(before).toBeUndefined();
    expect((await q("SELECT status FROM users WHERE uid = :u", { u: A }))[0].status).toBe("active");
  });

  it("a 403 that does not say \"not registered\" is an ordinary failure: A backs off, nobody is removed", async () => {
    install({ [`at-${A}`]: { player: 403 }, [`at-${B}`]: healthy(B) });
    const { deps } = tickDeps({ now: () => NOW, stores });
    const r = await runTick(deps, ZEN);
    const steps = r.detail!.steps as { uid: string; outcome: string }[];
    expect(steps.find((s) => s.uid === A)?.outcome).toBe("spotify-error");
    expect((await q("SELECT status FROM users WHERE uid = :u", { u: A }))[0].status).toBe("active");
  });

  /** Spotify refusing the given users with its "not registered" 403; everyone else healthy. */
  function refuse(...uids: string[]) {
    const spotify = tickSpotify({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) });
    const inner = spotify.fetch.getMockImplementation()!;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const bearer = new Headers(init?.headers).get("authorization");
        if (uids.some((u) => bearer === `Bearer at-${u}`)) {
          return new Response("Check settings on developer.spotify.com/dashboard, the user may not be registered.", { status: 403 });
        }
        return inner(input, init);
      }),
    );
  }
  const statuses = async () => (await q("SELECT uid, status FROM users ORDER BY uid")).map((x) => [x.uid, x.status]);

  it("…with Spotify's own words, A is removed at its second refusal while B, the admin, keeps working", async () => {
    refuse(A);
    const r = await runTick(tickDeps({ now: () => NOW, stores }).deps, ZEN);
    const steps = r.detail!.steps as { uid: string; outcome: string }[];
    expect(steps.find((s) => s.uid === A)?.outcome).toBe("not-registered");
    expect(steps.find((s) => s.uid === B)?.outcome).toBe("ok");
    // One refusal proves nothing about A alone: B's success came in the same moment.
    expect(await statuses()).toEqual([
      [A, "active"],
      [B, "active"],
    ]);
    expect(await row(A)).toMatchObject({ state: "backoff", last_error: "not-registered" });
    // Refused again after its backoff, with B served since: A alone is not registered.
    await runTick(tickDeps({ now: () => NOW + 4 * MIN, stores }).deps, ZEN);
    expect(await statuses()).toEqual([
      [A, "removed"],
      [B, "active"],
    ]);
  });

  it("every user refused that way at once (the owner's Premium lapsing): nobody is removed, everyone backs off", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("the user may not be registered", { status: 403 })));
    const { deps } = tickDeps({ now: () => NOW, stores });
    const r = await runTick(deps, ZEN);
    expect((r.detail!.steps as { outcome: string }[]).map((s) => s.outcome)).toEqual(["not-registered", "not-registered"]);
    expect((await q("SELECT status FROM users ORDER BY uid")).map((x) => x.status)).toEqual(["active", "active"]);
    expect((await q("SELECT state FROM sync_state ORDER BY uid")).map((x) => x.state)).toEqual(["backoff", "backoff"]);
  });

  it("…and when both had been working until that tick: their earlier successes do not count, nobody is removed", async () => {
    install({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) });
    await runTick(tickDeps({ now: () => NOW, stores }).deps, ZEN);
    refuse(A, B);
    for (const m of [4, 8, 16]) await runTick(tickDeps({ now: () => NOW + m * MIN, stores }).deps, ZEN);
    expect(await statuses()).toEqual([
      [A, "active"],
      [B, "active"],
    ]);
    expect((await q("SELECT state, last_error FROM sync_state ORDER BY uid")).map((x) => [x.state, x.last_error])).toEqual([
      ["backoff", "not-registered"],
      ["backoff", "not-registered"],
    ]);
  });

  it("…and when the refusals begin on different minutes (users on different ticks): B's success before the onset does not remove A", async () => {
    install({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) });
    await runTick(tickDeps({ now: () => NOW, stores }).deps, ZEN);
    refuse(A, B);
    // A's minute: B is not due, its last success (at NOW) came before anything was refused.
    await q("UPDATE sync_state SET next_probe_at = :t WHERE uid = :u", { t: NOW + 3 * MIN, u: B });
    await q("UPDATE sync_state SET next_probe_at = :t WHERE uid = :u", { t: NOW + 2 * MIN, u: A });
    await runTick(tickDeps({ now: () => NOW + 2 * MIN, stores }).deps, ZEN);
    // B's minute, then A's second refusal, then both again.
    for (const m of [3, 4, 8, 12]) await runTick(tickDeps({ now: () => NOW + m * MIN, stores }).deps, ZEN);
    expect(await statuses()).toEqual([
      [A, "active"],
      [B, "active"],
    ]);
  });

  it("the admin refused that way while a friend keeps working is never removed: he backs off", async () => {
    refuse(B);
    for (const m of [0, 4, 8]) await runTick(tickDeps({ now: () => NOW + m * MIN, stores }).deps, ZEN);
    expect(await statuses()).toEqual([
      [A, "active"],
      [B, "active"],
    ]);
    expect(await row(B)).toMatchObject({ state: "backoff", last_error: "not-registered" });
  });

  it(
    "A's Spotify hangs: A is abandoned at its 15 s deadline and backs off, B is ok, the reply is inside 20 s",
    async () => {
      install({ [`at-${A}`]: { player: "hang" }, [`at-${B}`]: healthy(B) });
      const { deps } = tickDeps({ now: () => NOW, stores });
      const t0 = Date.now();
      const r = await runTick(deps, ZEN);
      const took = Date.now() - t0;
      expect(took).toBeLessThan(20_000);
      expect(took).toBeGreaterThanOrEqual(15_000);
      const steps = r.detail!.steps as { uid: string; outcome: string }[];
      expect(steps.find((s) => s.uid === A)?.outcome).toBe("timeout");
      expect(steps.find((s) => s.uid === B)?.outcome).toBe("ok");
      // The abandoned step may still be running: its lease runs out on its own (71739 finding 2).
      expect(await row(A)).toMatchObject({ state: "backoff", last_error: "timeout", lease_owner: expect.any(String), lease_until: NOW + 50_000 });
      expect(stores[B].plays.size).toBe(2);
    },
    40_000,
  );

  it("whatever is unfinished at the reply goes to after(), and the reply says which steps are pending", async () => {
    install({ [`at-${A}`]: { player: "hang" }, [`at-${B}`]: healthy(B) });
    const { deps, afters } = tickDeps({ now: () => NOW, stores, config: { stepMs: 400, replyMs: 150 } });
    const t0 = Date.now();
    const r = await runTick(deps, ZEN);
    expect(Date.now() - t0).toBeLessThan(400);
    expect(r.body.after).toBe(true);
    expect((r.detail!.steps as { uid: string; outcome: string }[]).find((s) => s.uid === A)?.outcome).toBe("pending");
    expect(afters.length).toBeGreaterThanOrEqual(1);
    await Promise.all(afters);
    expect(await row(A)).toMatchObject({ last_error: "timeout", lease_owner: expect.any(String), lease_until: NOW + 50_000 });
  });
});

describe("T4: the lease and the brake's counter, through the tick", () => {
  it("a step that outlived its lease writes nothing to the queue, and the user is claimable once the lease runs out", async () => {
    install({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) });
    // B is not due; A's store takes longer than the 50-s lease to record its harvest, so A's step
    // finishes ok but its release comes after the lease ran out.
    await q("INSERT INTO sync_state (uid, state, next_probe_at) VALUES (:u, 'idle', :t)", { u: B, t: NOW + 3_600_000 });
    const record = stores[A].store.recordHarvest;
    let slow = true;
    stores[A].store.recordHarvest = async (plays, sp) => {
      if (slow) {
        slow = false;
        const real = Date.now.bind(Date);
        vi.spyOn(Date, "now").mockImplementation(() => real() + 60_000);
      }
      return record(plays, sp);
    };
    const r = await runTick(tickDeps({ now: () => NOW, stores }).deps, ZEN);
    vi.mocked(Date.now).mockRestore();
    expect((r.detail!.steps as { uid: string; outcome: string }[]).find((s) => s.uid === A)?.outcome).toBe("ok");
    expect(await row(A)).toMatchObject({ lease_owner: expect.any(String), next_probe_at: NOW, last_ok_at: null, last_harvest_at: null });
    // After lease_until (NOW + 50 s) the user is due again and the next tick's release lands.
    await runTick(tickDeps({ now: () => NOW + 51_000, stores }).deps, ZEN);
    expect(await row(A)).toMatchObject({ lease_owner: null, last_ok_at: NOW + 51_000 });
  });

  // Lane 71808: this case went on to a confirming refresh 10 minutes on (§5.4 step 2, removed);
  // what stays is that the stop lands although the store is slow.
  it("a dead grant met by a slow store still stops the user", async () => {
    install({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) });
    const tokenFor = tokenSource({
      [A]: () => {
        throw new RefreshError(true, "invalid_grant");
      },
    });
    // The status write takes longer than what is left of the 50-s lease. The tick stops the user
    // through markGrantDead's one batch (71736 F6).
    const first = tickDeps({ now: () => NOW, stores, tokenFor });
    const markGrantDead = first.deps.queue.markGrantDead;
    first.deps.queue = {
      ...first.deps.queue,
      markGrantDead: async (...args) => {
        const real = Date.now.bind(Date);
        vi.spyOn(Date, "now").mockImplementation(() => real() + 60_000);
        return markGrantDead(...args);
      },
    };
    await runTick(first.deps, ZEN);
    vi.mocked(Date.now).mockRestore();
    expect((await q("SELECT status FROM users WHERE uid = :u", { u: A }))[0].status).toBe("needs_reconnect");
    expect(await row(A)).toMatchObject({ last_error: "invalid_grant" });
  });

  it("the brake counts a harvest before it is made, and counts one Spotify refuses (§7.5 item 1)", async () => {
    const spotify = install({ [`at-${A}`]: { player: playing(`${A}-now`), recent: 502 }, [`at-${B}`]: healthy(B) });
    const harvestsBefore: number[] = [];
    const { deps } = tickDeps({ now: () => NOW, stores });
    deps.queue = {
      ...deps.queue,
      countRpCall: async (uid, day) => {
        harvestsBefore.push(spotify.calls.filter((c) => c.bearer === `at-${uid}` && c.path.endsWith("/recently-played")).length);
        return appQueueCount(uid, day);
      },
    };
    await runTick(deps, ZEN);
    expect(harvestsBefore).toEqual([0, 0]);
    expect((await q("SELECT uid, rp_calls FROM sync_state ORDER BY uid")).map((x) => [x.uid, x.rp_calls])).toEqual([
      [A, 1],
      [B, 1],
    ]);
  });

  it("the brake is on from Phase 4a: a user past the app's whole budget has a change held back (BRAKE_ON)", async () => {
    install({ [`at-${A}`]: { player: playing(`${A}-a`), recent: recent(A) }, [`at-${B}`]: healthy(B) });
    await runTick(tickDeps({ now: () => NOW, stores }).deps, ZEN);
    await q("UPDATE sync_state SET rp_calls = 500, quota_day = '2026-10-16' WHERE uid = :u", { u: A });
    const spotify = install({ [`at-${A}`]: { player: playing(`${A}-b`), recent: recent(A) }, [`at-${B}`]: healthy(B) });
    const r = await runTick(tickDeps({ now: () => NOW + 2 * MIN, stores }).deps, ZEN);
    // Phase 3 shipped the brake off and this case pinned it inert (lane 18's d0f0371). Phase 4a turns it
    // on (ac73d2b): the change waits (30 minutes, or the open app), so the step harvests nothing.
    const step = r.detail!.steps.find((s) => s.uid === A);
    expect(step).toMatchObject({ outcome: "ok" });
    expect(step?.trigger).toBeUndefined();
    expect(spotify.calls.filter((c) => c.bearer === `at-${A}` && c.path.endsWith("/recently-played"))).toEqual([]);
  });

  it("a harvest the client re-sends is counted before each send: a 403 retried once is two calls, two counts (§7.5 item 1)", async () => {
    // The client counts its re-send in the quota day of the wall clock (client.ts), the step in NOW's:
    // pin the clock to NOW, or the two land in different days once the real date passes NOW's quota day.
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    const spotify = install({ [`at-${A}`]: { player: playing(`${A}-now`), recent: 403 }, [`at-${B}`]: healthy(B) });
    await runTick(tickDeps({ now: () => NOW, stores }).deps, ZEN);
    expect(spotify.calls.filter((c) => c.bearer === `at-${A}` && c.path.endsWith("/recently-played")).length).toBe(2);
    expect((await q("SELECT uid, rp_calls FROM sync_state ORDER BY uid")).map((x) => [x.uid, x.rp_calls])).toEqual([
      [A, 2],
      [B, 1],
    ]);
  });
});

describe("T4: the rest of the tick", () => {
  it("at most one library rescan a tick, after the harvests, for a user whose step succeeded", async () => {
    install({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) });
    const { deps } = tickDeps({ now: () => NOW, stores });
    const r = await runTick(deps, ZEN);
    expect(stores[A].rescans + stores[B].rescans).toBe(1);
    const who = r.detail!.rescan as string;
    expect([A, B]).toContain(who);
    expect(Number((await row(who)).next_rescan_at)).toBe(NOW + 30 * MIN);
  });

  it("no rescan while the library bucket cools down (a long ban on it, client.ts)", async () => {
    install({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) });
    await q("INSERT INTO app_meta (key, value) VALUES ('cooldown:library', :v)", { v: String(NOW + 10 * MIN) });
    const { deps } = tickDeps({ now: () => NOW, stores });
    await runTick(deps, ZEN);
    expect(stores[A].rescans + stores[B].rescans).toBe(0);
  });

  // Lane 71812 (71740 A5): a rescan its deadline cut (a long Liked read) carries on 2 minutes on, not
  // 30; one the client's scan held off (A6) keeps the claim's 10-minute retry.
  it("a cut rescan books the next one 2 minutes on", async () => {
    install({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) });
    stores[A].rescanOutcome = "cut";
    stores[B].rescanOutcome = "cut";
    const r = await runTick(tickDeps({ now: () => NOW, stores }).deps, ZEN);
    expect(Number((await row(r.detail!.rescan as string)).next_rescan_at)).toBe(NOW + 2 * MIN);
  });

  it("a rescan the client's scan held off keeps the claim's 10-minute retry", async () => {
    install({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) });
    stores[A].rescanOutcome = "busy";
    stores[B].rescanOutcome = "busy";
    const r = await runTick(tickDeps({ now: () => NOW, stores }).deps, ZEN);
    expect(r.detail!.rescan).toBeUndefined();
    const due = (await q("SELECT next_rescan_at FROM sync_state WHERE next_rescan_at IS NOT NULL")).map((x) => Number(x.next_rescan_at));
    expect(due).toEqual([NOW + 10 * MIN]);
  });

  it("economy: a cut rescan still waits the 2-hour floor", async () => {
    install({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) });
    stores[A].rescanOutcome = "cut";
    stores[B].rescanOutcome = "cut";
    const r = await runTick(tickDeps({ now: () => NOW, stores, budgetMode: async () => "economy" }).deps, ZEN);
    expect(Number((await row(r.detail!.rescan as string)).next_rescan_at)).toBe(NOW + 120 * MIN);
  });

  // The budget's app-wide mode (src/lib/budget/, CAPACITY §6): rescans every 30 minutes, 2 hours
  // or never. The tick's own cadence (30 minutes active, 2.5 hours idle) is the normal mode's.
  it("economy: a rescan schedules the next one at least 2 hours on", async () => {
    install({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) });
    const { deps } = tickDeps({ now: () => NOW, stores, budgetMode: async () => "economy" });
    const r = await runTick(deps, ZEN);
    expect(stores[A].rescans + stores[B].rescans).toBe(1);
    expect(Number((await row(r.detail!.rescan as string)).next_rescan_at)).toBe(NOW + 120 * MIN);
  });

  it("freeze: no rescan, and nobody's due time moves", async () => {
    install({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) });
    const { deps } = tickDeps({ now: () => NOW, stores, budgetMode: async () => "freeze" });
    const r = await runTick(deps, ZEN);
    expect(stores[A].rescans + stores[B].rescans).toBe(0);
    expect(r.detail!.rescan).toBeUndefined();
    expect([(await row(A)).next_rescan_at, (await row(B)).next_rescan_at]).toEqual([null, null]);
  });

  it("no rescan when less than 10 s of the 20 remain", async () => {
    install({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) });
    const { deps } = tickDeps({ now: () => NOW, stores, config: { replyMs: 5_000 } });
    await runTick(deps, ZEN);
    expect(stores[A].rescans + stores[B].rescans).toBe(0);
  });

  it("the daily chores run in after() when daily_at is over 26 hours old, under lock:daily, once", async () => {
    install({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) });
    let t = NOW;
    const { deps, afters, daily } = tickDeps({ now: () => t, stores });
    const r = await runTick(deps, ZEN);
    expect(r.body.daily).toBe("started");
    await Promise.all(afters);
    expect(daily).toHaveBeenCalledTimes(1);
    expect(await getAppMeta("daily_at")).toBe(String(NOW));
    expect(await getAppMeta("lock:daily")).toBeNull();
    t = NOW + 25 * 3_600_000;
    await runTick(deps, ZEN);
    t = NOW + 26 * 3_600_000 + MIN;
    await runTick(deps, ZEN);
    await Promise.all(afters);
    expect(daily).toHaveBeenCalledTimes(2);
  });

  it("chores held by another tick's lock are not run twice", async () => {
    install({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) });
    await q("INSERT INTO app_meta (key, value) VALUES ('lock:daily', :v)", { v: `${Date.now() + 600_000}:other` });
    const { deps, afters, daily } = tickDeps({ now: () => NOW, stores });
    await runTick(deps, ZEN);
    await Promise.all(afters);
    expect(daily).not.toHaveBeenCalled();
  });

  it("the open app catches up a change the brake held back, under the same lease", async () => {
    install({ [`at-${A}`]: { player: playing(`${A}-now`), recent: recent(A) }, [`at-${B}`]: healthy(B) });
    const { deps } = tickDeps({ now: () => NOW, stores, config: { brakeOn: true } });
    await runTick(deps, ZEN);
    // Brake on, A past its share (the pool at 400 of 426, A 399 of it): changes now wait 15
    // minutes, except on opening the app. (Past the app's budget, 426, opening the app waits for
    // the 30-minute batch too: lane 71750, 71735 row 1.)
    await q("UPDATE sync_state SET rp_calls = 399, quota_day = '2026-10-16' WHERE uid = :u", { u: A });
    stores[A].probe = { ...stores[A].probe!, changes: 2 };
    const later = tickDeps({ now: () => NOW + 3 * MIN, stores, config: { brakeOn: true } });
    install({ [`at-${A}`]: { player: { trackId: `${A}-now`, isPlaying: true, progressMs: 185_000 }, recent: recent(A) } });
    expect(await runOpenApp(later.deps, { uid: A, load: true })).toEqual({ ran: true, outcome: "ok", trigger: "open-app" });
    expect(await row(A)).toMatchObject({ last_harvest_at: NOW + 3 * MIN, lease_owner: null });
  });

  it("the tab's own timer stands in only when no tick has stamped for 5 minutes", async () => {
    install({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) });
    const { deps } = tickDeps({ now: () => NOW, stores });
    await runTick(deps, ZEN);
    const soon = tickDeps({ now: () => NOW + 4 * MIN, stores });
    expect(await runOpenApp(soon.deps, { uid: A, load: false })).toEqual({ ran: false, reason: "cron" });
    const late = tickDeps({ now: () => NOW + 6 * MIN, stores });
    expect(await runOpenApp(late.deps, { uid: A, load: false })).toMatchObject({ ran: true, outcome: "ok" });
  });
});
