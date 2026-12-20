// Lane 71554, findings 71017-1 and 71084-3 (decided by lane 71590, DECIDED.md Q51 (c) and Q61 (a)).
//   71017-1  With CRON_SECRET_EXT equal to CRON_SECRET, cron-job.org's header passes cronCaller as the
//            Zenbook (cron-auth.ts tests CRON_SECRET first) and opens every cron route. The auth answer
//            stays; /api/cron/health answers red with reason "cron-secrets" while both are set and
//            equal, and never prints either secret.
//   71084-3  health.ts:4-5 "An input that cannot be measured is null and listed as unchecked, never
//            read as healthy": with one budget source unreadable and the other normal, the budget is
//            unchecked (the failed source may hold the economy the other lacks); a source that says
//            economy or freeze is still red.
// Red at 416e4bbf on the cases that assert the new answers; the rest pin today's answers.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const sim = vi.hoisted(() => ({
  modeThrows: false,
  recordThrows: false,
  stored: "normal" as string | null,
  recorded: ["normal"] as string[],
}));
vi.mock("@/lib/cron-auth", () => ({ cronCaller: (h: string | null) => (h === "Bearer ext" ? "ext" : null) }));
// Lane 71710 (converge/final): production's route reads the admin's store through adminStore, the
// owner's capture through readCapture and the isolation events and daily stamp from the app
// database (readHealth); stubbed healthy, as main's owner-store stub was.
vi.mock("@/lib/identity-read", () => ({
  adminStore: async () => ({
    uid: "ownerownerow",
    getHealthMarks: () =>
      Promise.resolve({
        quota_pace: JSON.stringify({ at: Date.now() - 3_600_000, ahead: false }),
        // The daily convention check's last result (lane 71789, 71784 F5).
        played_at_convention: JSON.stringify({ inverted: false, at: new Date(Date.now() - 3_600_000).toISOString() }),
      }),
  }),
}));
vi.mock("@/lib/capture-read", () => ({
  readCapture: async () => ({ health: { ok: true, staleForMs: 0, reason: null } }),
}));
vi.mock("@/lib/app-db", () => ({
  readHealth: async (now: number) => ({
    dailyAt: now - 3_600_000,
    // Both pingers a minute ago (lane 71789, 71784 F6).
    app: { events: {}, stuckDeletions: 0, reconnect: 0, backoff: 0, friendCapture: 0, removed: 0 },
    pingers: { zenbook: now - 60_000, ext: now - 60_000 },
    // The telemetry store answered last hour, and the last daily run failed nothing (71806-F3, F4).
    telemetryDownSince: null,
    failedChores: [],
  }),
  deleteAppMeta: async () => {},
  setAppMetaIfAbsent: async () => true,
  recordHealthRed: async () => {},
  // No token row under another key (71765 F5's count, measured with the stubbed TOKEN_KEYS).
  countTokenBlobsByKey: async () => ({}),
}));
vi.mock("@/lib/db", () => ({
  getBudgetMode: () => (sim.modeThrows ? Promise.reject(new Error("core store down")) : Promise.resolve(sim.stored)),
  readBudgetDay: () =>
    sim.recordThrows
      ? Promise.reject(new Error("telemetry down"))
      : Promise.resolve(sim.recorded.map((mode) => ({ mode }))),
  readMeter: () => Promise.resolve({ cpuUs: 0, invocations: 0, bytes: 0, lastAt: Date.now() - 60_000 }),
}));

import { GET } from "@/app/api/cron/health/route";

const call = async () => {
  const res = await GET(new Request("http://x/api/cron/health", { headers: { authorization: "Bearer ext" } }));
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as { ok: boolean; reasons: string[]; unchecked: string[] } };
};

const env = { zen: process.env.CRON_SECRET, ext: process.env.CRON_SECRET_EXT };
const setSecrets = (zen: string | undefined, ext: string | undefined) => {
  if (zen === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = zen;
  if (ext === undefined) delete process.env.CRON_SECRET_EXT;
  else process.env.CRON_SECRET_EXT = ext;
};

beforeAll(() => vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 18, 12) }));
afterAll(() => {
  vi.useRealTimers();
  setSecrets(env.zen, env.ext);
});
beforeEach(() => {
  Object.assign(sim, { modeThrows: false, recordThrows: false, stored: "normal", recorded: ["normal"] });
  setSecrets("zen-secret-71554", "ext-secret-71554");
  // A first key, so 71765's token-key count (71736 F5) is measured, as health-4a.test.ts does.
  vi.stubEnv("TOKEN_KEYS", `v1:${Buffer.alloc(32).toString("base64")}`);
});
afterEach(() => setSecrets(env.zen, env.ext));

describe("71017-1: the health check reports CRON_SECRET_EXT equal to CRON_SECRET", () => {
  it("distinct secrets answer green (today's answer)", async () => {
    expect(await call()).toMatchObject({ status: 200, body: { ok: true, reasons: [], unchecked: [] } });
  });

  it("equal secrets answer 500 with reason cron-secrets, and the reply holds neither secret", async () => {
    setSecrets("same-secret-71554", "same-secret-71554");
    const r = await call();
    expect(r.status).toBe(500);
    expect(r.body).toEqual({ ok: false, reasons: ["cron-secrets"], unchecked: [] });
    expect(r.text).not.toContain("same");
    expect(r.text).not.toContain("71554");
  });

  it("only when both are set: both empty, or one unset, is not reported", async () => {
    setSecrets("", "");
    expect((await call()).body.reasons).toEqual([]);
    setSecrets(undefined, undefined);
    expect((await call()).body.reasons).toEqual([]);
    setSecrets("zen-secret-71554", undefined);
    expect((await call()).body.reasons).toEqual([]);
  });
});

describe("71084-3: one budget source unreadable lists the budget unchecked unless the other says economy or freeze", () => {
  it("the daily record unreadable, the stored mode normal: budget unchecked", async () => {
    sim.recordThrows = true;
    expect(await call()).toMatchObject({ status: 200, body: { ok: true, reasons: [], unchecked: ["budget"] } });
  });

  it("the stored mode unreadable, the record normal: budget unchecked", async () => {
    sim.modeThrows = true;
    expect(await call()).toMatchObject({ status: 200, body: { ok: true, reasons: [], unchecked: ["budget"] } });
  });

  it("one source unreadable, the other economy or freeze: red (today's answer)", async () => {
    sim.recordThrows = true;
    sim.stored = "freeze";
    expect((await call()).body).toEqual({ ok: false, reasons: ["budget"], unchecked: [] });
    Object.assign(sim, { recordThrows: false, modeThrows: true, recorded: ["normal", "economy"] });
    expect((await call()).body).toEqual({ ok: false, reasons: ["budget"], unchecked: [] });
  });

  it("both readable and normal is green; the stored mode never written with the record normal is green (today's answers)", async () => {
    expect((await call()).body).toEqual({ ok: true, reasons: [], unchecked: [] });
    sim.stored = null;
    expect((await call()).body).toEqual({ ok: true, reasons: [], unchecked: [] });
  });

  it("both unreadable: budget unchecked (today's answer)", async () => {
    Object.assign(sim, { recordThrows: true, modeThrows: true });
    expect((await call()).body.unchecked).toEqual(["budget"]);
  });
});
