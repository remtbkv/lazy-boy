// Lane 71789, finding 71784 F5: the played_at convention check's verdict reaches the hourly health
// check. The daily chores' checkPlayedAtConvention wrote `meta.played_at_convention` "for a
// capture-health surface to read", and none read it: had Spotify switched played_at to start
// stamps, every skip verdict and listened time would invert for every user with the check green.
import { beforeEach, describe, expect, it } from "vitest";
import { DAILY_STALE_MS, healthVerdict } from "@/lib/health";
import { GET } from "@/app/api/cron/health/route";
import { meterFlush, setBudgetMode, type PlayRecord } from "@/lib/db";
import { rawClient, resetStore } from "../adversarial/helpers";
import { ownerStore, ownerUid } from "../owner-store";
import { appDatabaseUrl, getAppMeta, setAppMeta } from "@/lib/app-db";
import { createClient } from "@libsql/client";

const healthy = { ok: true, staleForMs: 60_000, reason: null } as const;
const base = { isolationEvents: 0, ownerCapture: healthy, dailyAgeMs: 0, quotaAhead: false, budgetMode: "normal" as const, meterAgeMs: 0 };

describe("healthVerdict: the played_at convention", () => {
  it("red when inverted, unchecked when no recent mark, silent when not given", () => {
    expect(healthVerdict({ ...base, conventionInverted: true })).toEqual({ ok: false, reasons: ["convention"], unchecked: [] });
    expect(healthVerdict({ ...base, conventionInverted: false })).toEqual({ ok: true, reasons: [], unchecked: [] });
    expect(healthVerdict({ ...base, conventionInverted: null })).toEqual({ ok: true, reasons: [], unchecked: ["convention"] });
    expect(healthVerdict(base)).toEqual({ ok: true, reasons: [], unchecked: [] });
  });
});

let n = 0;
const play = (playedAt: string, trackId: string, durationMs: number): PlayRecord => ({
  trackId,
  name: `Song ${trackId}${++n}`,
  artist: "Artist",
  uri: `spotify:track:${trackId}`,
  album: null,
  albumImage: null,
  durationMs,
  playedAt,
  contextType: null,
  contextUri: null,
});

describe("/api/cron/health reads the convention mark", () => {
  const call = async () => {
    const r = await GET(new Request("http://x/api/cron/health", { headers: { authorization: "Bearer ext-secret" } }));
    return { status: r.status, body: (await r.json()) as { ok: boolean; reasons: string[]; unchecked: string[] } };
  };
  const mark = (inverted: boolean, at: number) =>
    ownerStore().setHealthMark("played_at_convention", JSON.stringify({ pairs: 30, later: inverted ? 1 : 20, earlier: inverted ? 20 : 1, inverted, at: new Date(at).toISOString() }));

  beforeEach(async () => {
    process.env.CRON_SECRET = "zen-secret";
    process.env.CRON_SECRET_EXT = "ext-secret";
    await resetStore();
    await getAppMeta("schema_version");
    const app = createClient({ url: appDatabaseUrl(), intMode: "number" });
    try {
      for (const t of ["user_tokens", "sync_state", "users"]) await app.execute(`DELETE FROM ${t}`);
      await app.execute({
        sql: `INSERT INTO users (uid, account_id, spotify_id, db_name, status, status_at, is_admin, session_epoch, invited_at)
              VALUES (?, 'acct', 'sp', 'lazyboy', 'active', 0, 1, 0, 0)`,
        args: [ownerUid()],
      });
      await app.execute({ sql: "INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (?, 'v1.x', 0, 0)", args: [ownerUid()] });
      await app.execute({ sql: "INSERT INTO sync_state (uid, state, next_probe_at, last_ok_at) VALUES (?, 'idle', 0, ?)", args: [ownerUid(), Date.now() - 120_000] });
    } finally {
      app.close();
    }
    await setAppMeta("daily_at", String(Date.now() - 3_600_000));
    await ownerStore().setHealthMark("quota_pace", JSON.stringify({ at: Date.now() - 3_600_000, ahead: false }));
    await setBudgetMode("normal");
    await meterFlush([{ day: new Date().toISOString().slice(0, 10), route: "/api/cron/sync", uid: "-", invocations: 1, cpuUs: 1, wallMs: 1, bytes: 0 }]);
  });

  it("the daily check finding start stamps turns the check red with convention", async () => {
    const store = ownerStore();
    await store.recordPlays([]);
    const start = Date.now() - 2 * 86_400_000;
    const durs = [200_000, 180_000];
    // Each gap equals the EARLIER play's duration: start stamps (tests/store-plays.test.ts's case).
    await store.recordPlays(
      Array.from({ length: 25 }, (_, i) => play(new Date(start + i * 190_000 + (i % 2) * 10_000).toISOString(), `cv${i}`, durs[i % 2])),
    );
    expect(await store.checkPlayedAtConvention()).toMatchObject({ inverted: true });
    const red = await call();
    expect(red.status).toBe(500);
    expect(red.body.reasons).toContain("convention");
  });

  it("a fresh mark that holds is green; one older than 26 hours, or none, is unchecked", async () => {
    await mark(false, Date.now() - 3_600_000);
    const ok = await call();
    expect(ok.body.reasons).not.toContain("convention");
    expect(ok.body.unchecked).not.toContain("convention");

    await mark(true, Date.now() - DAILY_STALE_MS - 60_000);
    const old = await call();
    expect(old.body.reasons).not.toContain("convention");
    expect(old.body.unchecked).toContain("convention");

    await mark(true, Date.now() - 60_000);
    expect((await call()).body.reasons).toContain("convention");

    await (await rawClient()).execute("DELETE FROM meta WHERE key = 'played_at_convention'");
    const none = await call();
    expect(none.body.reasons).not.toContain("convention");
    expect(none.body.unchecked).toContain("convention");
  });
});
