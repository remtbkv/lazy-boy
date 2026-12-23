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
import { createClient } from "@libsql/client";
import { appDatabaseUrl } from "@/lib/app-db";
import { readCapture } from "@/lib/capture-read";
import type { Uid } from "@/lib/identity";
import { ownerStore, ownerUid } from "./owner-store";
import { rawClient, resetStore } from "./adversarial/helpers";
import { seedAdmin } from "./lane71710-admin-seed";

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

// Lane 71710 (converge): production reads capture from the app database (capture-read.ts readCapture:
// sync_state.last_ok_at, stale past 30 min), where main read the user store's meta.last_sync (stale
// past 2 h). The known answers move onto it: 3 h old is stale, aged 3 h; 10 min old is ok, aged 10 min.
async function lastOkAt(at: number): Promise<void> {
  const app = createClient({ url: appDatabaseUrl(), intMode: "number" });
  try {
    await app.execute({ sql: "UPDATE sync_state SET last_ok_at = ? WHERE uid = ?", args: [at, ownerUid()] });
  } finally {
    app.close();
  }
}

describe("lane 70512: readCapture measures the stamp's age against now", () => {
  beforeEach(async () => {
    await seedAdmin();
  });

  it("a last_ok_at 3 h old is stale, aged 3 h", async () => {
    await lastOkAt(NOW - 3 * H);
    expect((await readCapture(ownerUid() as Uid, NOW)).health).toEqual({ ok: false, staleForMs: 3 * H, reason: "stale" });
  });

  it("a last_ok_at 10 min old is ok, aged 10 min", async () => {
    await lastOkAt(NOW - 10 * 60_000);
    expect((await readCapture(ownerUid() as Uid, NOW)).health).toEqual({ ok: true, staleForMs: 10 * 60_000, reason: null });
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
