// docs/FRIENDS.md §6 step 3: the tick hands each step its user's own delivery, only under
// SIGNUPS=invite, and the step runs it only when its /me/player probe answered a player, with that
// user's own client (their bearer).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta } from "@/lib/app-db";
import { mintUid, type Uid } from "@/lib/identity";
import { runTick } from "@/lib/sync/tick";
import { freshAppDb, seedUser } from "./harness";
import { ZEN, memoryStepStore, stubCronSecrets, tickDeps, tickSpotify, type Script } from "./tick-harness";

const A: Uid = mintUid("aaaaaaaaaaaa");
const B: Uid = mintUid("bbbbbbbbbbbb");
const NOW = Date.UTC(2026, 9, 16, 18, 0);
let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;

const playing = (uid: string): Script => ({ player: { trackId: `${uid}-now`, isPlaying: true, progressMs: 5_000 }, recent: [] });
const idle: Script = { player: null, recent: [] };

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  await seedUser(db.raw(), { uid: A, status: "active" });
  await seedUser(db.raw(), { uid: B, status: "active", admin: true });
  for (const u of [A, B]) await q("INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (:u, 'v1.x', 0, 0)", { u });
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

async function tickWith(scripts: Record<string, Script>, signups: "invite" | "owner") {
  const spotify = tickSpotify(scripts);
  vi.stubGlobal("fetch", spotify.fetch);
  const calls: { uid: string; bearerSeen: string | null }[] = [];
  const stores = { [A]: memoryStepStore(A), [B]: memoryStepStore(B) };
  const { deps } = tickDeps({ now: () => NOW, stores, config: { signups, friendsLinking: true } });
  deps.deliverHeld = async (uid, add) => {
    const before = spotify.calls.length;
    await add(`spotify:track:for-${uid}`).catch(() => {});
    calls.push({ uid, bearerSeen: spotify.calls[before]?.bearer ?? null });
  };
  await runTick(deps, ZEN);
  return calls;
}

describe("the tick's delivery hook", () => {
  it("runs for a user whose probe saw a player, with that user's own token, and not for one with no player", async () => {
    const calls = await tickWith({ [`at-${A}`]: playing(A), [`at-${B}`]: idle }, "invite");
    expect(calls).toEqual([{ uid: A, bearerSeen: `at-${A}` }]);
  }, 30_000);

  it("never runs under SIGNUPS=owner", async () => {
    const calls = await tickWith({ [`at-${A}`]: playing(A), [`at-${B}`]: playing(B) }, "owner");
    expect(calls).toEqual([]);
  }, 30_000);
});
