// Lane 71789, finding 71784 F1: the cron's probe reads a private session as nothing playing.
// Spotify lists no private-session plays (docs/GOTCHAS.md "Player simulation"), so a harvest
// fired by a track change seen in one reads the same 50 plays and stores nothing, one scarce
// recently-played call per track. /me/player carries device.is_private_session.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta } from "@/lib/app-db";
import { UNWATCHED_BATCH_MS } from "@/lib/harvest-policy";
import { mintUid, type Uid } from "@/lib/identity";
import { Resources } from "@/lib/spotify/resources";
import { runTick } from "@/lib/sync/tick";
import { freshAppDb, seedUser } from "./harness";
import { ZEN, memoryStepStore, stubCronSecrets, tickDeps } from "./tick-harness";

const R: Uid = mintUid("rrrrrrrrrrrr");
const NOW = Date.UTC(2026, 9, 16, 18, 0);
let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
let stores: { [k: string]: ReturnType<typeof memoryStepStore> };

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  await seedUser(db.raw(), { uid: R, status: "active", admin: true });
  await q("INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (:u, 'v1.x', 0, 0)", { u: R });
  stores = { [R]: memoryStepStore(R) };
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

const rawTrack = (id: string) => ({
  id,
  name: `name ${id}`,
  uri: `spotify:track:${id}`,
  type: "track",
  artists: [{ name: `artist ${id}` }],
  album: { name: `album ${id}`, images: [] },
  duration_ms: 180_000,
});

/** A Spotify whose player plays `now.track`, privately while `now.private`. */
function player(now: { track: string; private: boolean }) {
  const paths: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      paths.push(url.pathname);
      if (url.pathname === "/v1/me/player") {
        return Response.json({ is_playing: true, progress_ms: 5_000, item: rawTrack(now.track), device: { is_private_session: now.private } });
      }
      if (url.pathname === "/v1/me/player/recently-played") return Response.json({ items: [] });
      return new Response("not scripted", { status: 404 });
    }),
  );
  return { harvests: () => paths.filter((p) => p.endsWith("/recently-played")).length };
}

describe("71784 F1: a private session", () => {
  it("playerState carries the device's private-session flag", async () => {
    player({ track: "p1", private: true });
    expect(await new Resources("at").playerState()).toMatchObject({ trackId: "p1", isPlaying: true, privateSession: true });
    player({ track: "n1", private: false });
    expect(await new Resources("at").playerState()).toMatchObject({ trackId: "n1", privateSession: false });
  });

  it("a track change seen in a private session sends no recently-played call", async () => {
    const now = { track: "p1", private: true };
    const sp = player(now);
    let clock = NOW;
    const { deps } = tickDeps({ now: () => clock, stores, config: { signups: "owner" } });
    // Tick 1: the first step ever harvests once (the backstop: nothing harvested yet).
    expect((await runTick(deps, ZEN)).detail?.steps[0]).toMatchObject({ outcome: "ok", trigger: "backstop" });
    expect(sp.harvests()).toBe(1);
    // Ticks 2 to 4, two minutes apart: the private session moves to another track each time.
    for (const t of ["p2", "p3", "p4"]) {
      now.track = t;
      clock += 120_000;
      expect((await runTick(deps, ZEN)).detail?.steps[0]).toEqual({ uid: R, outcome: "ok" });
    }
    expect(sp.harvests(), "recently-played calls for private-session track changes").toBe(1);
  }, 30_000);

  it("the first private probe after normal listening harvests the session tail, then nothing until normal playback", async () => {
    const now = { track: "n1", private: false };
    const sp = player(now);
    let clock = NOW;
    const { deps } = tickDeps({ now: () => clock, stores, config: { signups: "owner" } });
    expect((await runTick(deps, ZEN)).detail?.steps[0]).toMatchObject({ outcome: "ok", trigger: "backstop" });
    // Two minutes on the user turns a private session on: what they played before it is the tail.
    now.private = true;
    now.track = "p1";
    clock += 120_000;
    expect((await runTick(deps, ZEN)).detail?.steps[0]).toMatchObject({ outcome: "ok", trigger: "tail" });
    expect(sp.harvests()).toBe(2);
    // Two minutes on, another private track: no change, no call.
    now.track = "p2";
    clock += 120_000;
    expect((await runTick(deps, ZEN)).detail?.steps[0]).toEqual({ uid: R, outcome: "ok" });
    expect(sp.harvests()).toBe(2);
    // Normal playback returns with a new track: that is a change again. On land (converge/final) an unwatched
    // change waits UNWATCHED_BATCH_MS after the last harvest (lane 71805, audit 71804 F1): counted now, harvested
    // once that long has passed since the tail's harvest.
    now.private = false;
    now.track = "n2";
    clock += 120_000;
    expect((await runTick(deps, ZEN)).detail?.steps[0]).toEqual({ uid: R, outcome: "ok" });
    expect(sp.harvests()).toBe(2);
    clock = NOW + 120_000 + UNWATCHED_BATCH_MS;
    expect((await runTick(deps, ZEN)).detail?.steps[0]).toMatchObject({ outcome: "ok", trigger: "change" });
    expect(sp.harvests()).toBe(3);
  }, 30_000);
});
