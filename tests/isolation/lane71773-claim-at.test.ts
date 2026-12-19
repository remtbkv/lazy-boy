// Lane 71773, lane 71739's finding 6: the tick stamps `tick_at` before its claim, and the open
// tab's 2-minute timer stood in only when that stamp was 5 minutes old. Ticks whose claims all
// failed (a 5 s claim against a slow app database, a claim statement a deploy broke) still
// stamped, so no tab ever took over. The tab now reads `claim_at`, written only after a claim
// answered (PLAN §7.6: "or every tick failing at its claim").
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getAppMeta } from "@/lib/app-db";
import { mintUid, type Uid } from "@/lib/identity";
import { appQueue, runOpenApp, runTick } from "@/lib/sync/tick";
import { freshAppDb, seedUser } from "./harness";
import { ZEN, memoryStepStore, stubCronSecrets, tickDeps, tickSpotify, type Script } from "./tick-harness";

const A: Uid = mintUid("aaaaaaaaaaaa");
const B: Uid = mintUid("bbbbbbbbbbbb");
const NOW = Date.UTC(2026, 9, 16, 18, 0);
const MIN = 60_000;

let db: ReturnType<typeof freshAppDb>;
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
let stores: { [k: string]: ReturnType<typeof memoryStepStore> };

const healthy = (uid: string): Script => ({
  player: { trackId: `${uid}-now`, isPlaying: true, progressMs: 5_000 },
  recent: [{ trackId: `${uid}-t1`, playedAt: "2026-10-16T17:55:00.000Z" }],
});

/** The app queue with a claim that always fails, as a claim statement a deploy broke would. */
const brokenClaim = {
  ...appQueue,
  claimDueUsers: async () => {
    throw new Error("claim: no such column");
  },
};

const meta = async (key: string) => (await q("SELECT value FROM app_meta WHERE key = :k", { k: key }))[0]?.value ?? null;

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  await seedUser(db.raw(), { uid: A, status: "active" });
  await seedUser(db.raw(), { uid: B, status: "active", admin: true });
  for (const u of [A, B]) await q("INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (:u, 'v1.x', 0, 0)", { u });
  stores = { [A]: memoryStepStore(A), [B]: memoryStepStore(B) };
  stubCronSecrets();
  vi.stubGlobal("fetch", tickSpotify({ [`at-${A}`]: healthy(A), [`at-${B}`]: healthy(B) }).fetch);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  db.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("lane 71773 (71739 finding 6): the tab's fallback reads the last claim that answered", () => {
  it("ticks that stamp but fail at their claim for over 5 minutes: the tab's timer takes over", async () => {
    // A tick whose claim works, then three a minute or two apart whose claims fail.
    expect((await runTick(tickDeps({ now: () => NOW, stores }).deps, ZEN)).status).toBe(200);
    for (const at of [NOW + 2 * MIN, NOW + 4 * MIN, NOW + 6 * MIN]) {
      const r = await runTick(tickDeps({ now: () => at, stores, queue: brokenClaim }).deps, ZEN);
      expect(r.body).toEqual({ ok: true, skipped: "store" });
    }
    expect(await meta("tick_at")).toBe(String(NOW + 6 * MIN));
    // 30 s after the last stamp, 6.5 minutes after the last claim that answered.
    const tab = tickDeps({ now: () => NOW + 6.5 * MIN, stores });
    expect(await runOpenApp(tab.deps, { uid: A, load: false })).toMatchObject({ ran: true, outcome: "ok" });
    expect(stores[A].plays.size).toBe(1);
  });

  it("a tick whose claim answers stamps claim_at, so the tab's timer stays out for 5 minutes", async () => {
    await runTick(tickDeps({ now: () => NOW, stores }).deps, ZEN);
    expect(await meta("claim_at")).toBe(String(NOW));
    const soon = tickDeps({ now: () => NOW + 4.5 * MIN, stores });
    expect(await runOpenApp(soon.deps, { uid: A, load: false })).toEqual({ ran: false, reason: "cron" });
  });

  it("a claim that answers with nobody due still stamps claim_at", async () => {
    await runTick(tickDeps({ now: () => NOW, stores }).deps, ZEN);
    // 50 s on: past the 45 s stamp window, and both users due two minutes after NOW.
    const r = await runTick(tickDeps({ now: () => NOW + 50_000, stores }).deps, ZEN);
    expect(r.body).toMatchObject({ ok: true, steps: [] });
    expect(await meta("claim_at")).toBe(String(NOW + 50_000));
  });

  it("a tick that fails at its claim leaves claim_at as the last one that answered", async () => {
    await runTick(tickDeps({ now: () => NOW, stores }).deps, ZEN);
    await runTick(tickDeps({ now: () => NOW + 2 * MIN, stores, queue: brokenClaim }).deps, ZEN);
    expect(await meta("tick_at")).toBe(String(NOW + 2 * MIN));
    expect(await meta("claim_at")).toBe(String(NOW));
  });
});
