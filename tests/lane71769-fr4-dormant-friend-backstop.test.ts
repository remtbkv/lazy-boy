// Lane 71769, 71740 For Rem 4 (pending Rem): a friend with no sign-in for 30 days drops to the
// 2-hour backstop alone. Their step makes no /me/player probe, harvests only when the last harvest
// is 2 hours old, books their next step 2 hours on in place of 2 minutes, and gets no library
// rescan: 12 recently-played calls a day in place of about 730 calls. The admin never drops, a
// friend inside the 30 days is unchanged, and a sign-in brings the friend's next step back to now.
// Real app database (the claim, the lease, the release), each user's store in memory, a Spotify
// scripted per bearer (T4's harness).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta, recordSignIn } from "@/lib/app-db";
import { mintUid, type Uid } from "@/lib/identity";
import { runTick } from "@/lib/sync/tick";
import { freshAppDb, seedUser } from "./isolation/harness";
import { ZEN, memoryStepStore, stubCronSecrets, tickDeps, tickSpotify, type Script } from "./isolation/tick-harness";

const A: Uid = mintUid("aaaaaaaaaaaa"); // the friend
const B: Uid = mintUid("bbbbbbbbbbbb"); // the admin
const NOW = Date.UTC(2026, 11, 19, 18, 0);
const MIN = 60_000;
const DAY = 86_400_000;

let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
let stores: { [k: string]: ReturnType<typeof memoryStepStore> };

const healthy = (uid: string): Script => ({
  player: { trackId: `${uid}-now`, isPlaying: true, progressMs: 5_000 },
  recent: [{ trackId: `${uid}-t1`, playedAt: "2026-12-19T17:55:00.000Z" }],
});

function install() {
  const spotify = tickSpotify({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) });
  vi.stubGlobal("fetch", spotify.fetch);
  return spotify;
}
const callsOf = (spotify: ReturnType<typeof install>, uid: string) =>
  spotify.calls.filter((c) => c.bearer === `at-${uid}`).map((c) => c.path).sort();
const row = async (uid: string) => (await q("SELECT * FROM sync_state WHERE uid = :u", { u: uid }))[0];

async function signedInAt(uid: string, at: number) {
  await q("UPDATE users SET last_sign_in = :at WHERE uid = :u", { at, u: uid });
}

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  await seedUser(db.raw(), { uid: A, status: "active" });
  await seedUser(db.raw(), { uid: B, status: "active", admin: true });
  for (const u of [A, B]) await q("INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (:u, 'v1.x', 0, 0)", { u });
  stores = { [A]: memoryStepStore(A), [B]: memoryStepStore(B) };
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

describe("a friend with no sign-in for 30 days (71740 For Rem 4)", () => {
  it("makes no probe, harvests on the backstop, and is next due 2 hours on; the admin is unchanged", async () => {
    await signedInAt(A, NOW - 31 * DAY);
    await signedInAt(B, NOW - 31 * DAY);
    const spotify = install();
    const { deps, afters } = tickDeps({ now: () => NOW, stores });
    const r = await runTick(deps, ZEN);
    await Promise.all(afters);
    expect(r.detail!.steps).toEqual(expect.arrayContaining([{ uid: A, outcome: "ok", trigger: "backstop", added: 1 }]));
    expect(callsOf(spotify, A)).toEqual(["/v1/me/player/recently-played"]);
    expect(callsOf(spotify, B)).toEqual(["/v1/me/player", "/v1/me/player/recently-played"]);
    const a = await row(A);
    expect(Number(a.next_probe_at)).toBe(NOW + 2 * 60 * MIN);
    expect(Number(a.last_harvest_at)).toBe(NOW);
    expect(Number((await row(B)).next_probe_at) - NOW).toBeLessThanOrEqual(210_000);
  });

  it("is not claimed again until the 2 hours are up, then harvests unprobed, and gets no library rescan", async () => {
    await signedInAt(A, NOW - 31 * DAY);
    install();
    const t1 = tickDeps({ now: () => NOW, stores });
    await runTick(t1.deps, ZEN);
    await Promise.all(t1.afters);
    const quiet = install();
    const t2 = tickDeps({ now: () => NOW + 3 * MIN, stores });
    await runTick(t2.deps, ZEN);
    await Promise.all(t2.afters);
    expect(callsOf(quiet, A)).toEqual([]);
    // Only the friend can be the rescan's pick at the third tick: the admin's is far off.
    await q("UPDATE sync_state SET next_rescan_at = :far WHERE uid = :u", { far: NOW + 365 * DAY, u: B });
    await q("UPDATE sync_state SET next_rescan_at = NULL WHERE uid = :u", { u: A });
    const due = install();
    const t3 = tickDeps({ now: () => NOW + 121 * MIN, stores });
    const r3 = await runTick(t3.deps, ZEN);
    await Promise.all(t3.afters);
    expect(r3.detail!.steps).toEqual(expect.arrayContaining([{ uid: A, outcome: "ok", trigger: "backstop", added: 0 }]));
    expect(callsOf(due, A)).toEqual(["/v1/me/player/recently-played"]);
    expect(stores[A].rescans).toBe(0);
  });

  it("a friend who signed in 29 days ago is probed every 2 minutes as before", async () => {
    await signedInAt(A, NOW - 29 * DAY);
    const spotify = install();
    await runTick(tickDeps({ now: () => NOW, stores }).deps, ZEN);
    expect(callsOf(spotify, A)).toEqual(["/v1/me/player", "/v1/me/player/recently-played"]);
    expect(Number((await row(A)).next_probe_at) - NOW).toBeLessThanOrEqual(210_000);
  });

  it("a sign-in brings the friend's next step back to now, and the step probes again", async () => {
    await signedInAt(A, NOW - 31 * DAY);
    install();
    await runTick(tickDeps({ now: () => NOW, stores }).deps, ZEN);
    expect(Number((await row(A)).next_probe_at)).toBe(NOW + 2 * 60 * MIN);
    await recordSignIn(A, `sp-${A}`, NOW + 10 * MIN);
    expect(Number((await row(A)).next_probe_at)).toBeLessThanOrEqual(NOW + 10 * MIN);
    const spotify = install();
    await runTick(tickDeps({ now: () => NOW + 10 * MIN, stores }).deps, ZEN);
    expect(callsOf(spotify, A)).toContain("/v1/me/player");
  });
});
