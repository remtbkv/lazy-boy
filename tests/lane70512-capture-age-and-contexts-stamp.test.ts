// Lane 70512 (hand mutants over db.ts's search-payload and slow-marker sections). Two store reads
// whose real implementations no test ran with a known answer:
//  - getCaptureHealth's age: capture-health.test.ts's store case checks only "never synced" and
//    "just synced", so the clock argument could be anything that makes a fresh stamp ok. A stamp
//    3 h old must read stale with its age (the Home banner and /usage card's "stopped 3 h ago",
//    the hourly health check's capture verdict).
//  - getContextsFullCheckAt: sync/history.ts runs the once-a-day full context pass when
//    `Date.now() - getContextsFullCheckAt() > 24 h`, and the comment says "0 = never". The sync
//    tests stub the store, so the real read's absent-row answer was unpinned.
// Known answers over the throwaway local SQLite file (tests/setup.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ownerStore } from "./owner-store";
import { rawClient, resetStore } from "./adversarial/helpers";

const store = ownerStore();
const H = 3_600_000;
const NOW = Date.parse("2026-12-09T15:00:00.000Z");

async function setMetaRaw(key: string, value: string): Promise<void> {
  const c = await rawClient();
  await c.execute({
    sql: "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    args: [key, value],
  });
}

describe("lane 70512: getCaptureHealth measures the stamp's age against now", () => {
  beforeEach(async () => {
    await resetStore();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
    await store.setSpotifyTokens({ accessToken: "a", refreshToken: "r", expiresAt: 0 });
  });
  afterEach(() => vi.useRealTimers());

  it("a last_sync 3 h old is stale, aged 3 h", async () => {
    await setMetaRaw("last_sync", new Date(NOW - 3 * H).toISOString());
    expect(await store.getCaptureHealth()).toEqual({ ok: false, staleForMs: 3 * H, reason: "stale" });
  });

  it("a last_sync 1 h old is ok, aged 1 h", async () => {
    await setMetaRaw("last_sync", new Date(NOW - H).toISOString());
    expect(await store.getCaptureHealth()).toEqual({ ok: true, staleForMs: H, reason: null });
  });
});

describe("lane 70512: the contexts full-check stamp", () => {
  beforeEach(async () => {
    await resetStore();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW));
  });
  afterEach(() => vi.useRealTimers());

  it("never stamped reads 0, so the first sync's full pass is due", async () => {
    expect(await store.getContextsFullCheckAt()).toBe(0);
  });

  it("an unparseable stamp reads 0", async () => {
    await setMetaRaw("contexts_full_check_at", "garbage");
    expect(await store.getContextsFullCheckAt()).toBe(0);
  });

  it("set stamps now, and get reads it back", async () => {
    await store.setContextsFullCheckAt();
    expect(await store.getContextsFullCheckAt()).toBe(NOW);
  });
});
