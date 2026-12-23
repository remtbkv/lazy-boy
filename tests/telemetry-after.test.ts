// Fire-and-forget telemetry writes ride after() (docs/GOTCHAS.md "Two clients"). On its own
// client a `void` insert is not sent before the handler returns, and Vercel suspends the
// function with the response: api_log from the 2-min cron ticks went from 12-17 rows per
// 10 min to 0 after the store split (lane 1903). Here after() collects its callbacks the way
// Next holds them until the response is out; each test returns from its "handler" first,
// checks nothing was written yet, then drains the callbacks and expects the row. The cron
// tick ran through the real /api/cron/sync route until lane 71710 (see below); the rest use the real db.ts on throwaway files and a
// scripted fetch standing in for Spotify.
import { createClient } from "@libsql/client";
import { rmSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const telemetryUrl = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const u = `file:${path.join(mkdtempSync(path.join(tmpdir(), "lazyboy-tel-")), "telemetry.db")}`;
  process.env.TELEMETRY_DATABASE_URL = u;
  process.env.CRON_SECRET = "zen-s3cret";
  return u;
});
// Remove this file's temp dirs after its tests (finding 71003-1).
afterAll(() => rmSync(path.dirname(telemetryUrl.slice("file:".length)), { recursive: true, force: true }));

const pending = vi.hoisted(() => ({ tasks: [] as (() => unknown)[], outsideRequest: false }));
vi.mock("next/server", () => ({
  after: (task: () => unknown) => {
    // What the real after() does with no request scope (a script, a test without this mock).
    if (pending.outsideRequest) throw new Error("`after` was called outside a request scope.");
    pending.tasks.push(task);
  },
}));

/** The response has gone out: run what after() was handed. */
async function drainAfter() {
  while (pending.tasks.length) await Promise.all(pending.tasks.splice(0).map((t) => t()));
}

/** Let any write that was NOT deferred run to completion. */
const settle = () => new Promise((r) => setTimeout(r, 50));

const tel = createClient({ url: telemetryUrl, intMode: "number" });
async function count(table: string, where = "1"): Promise<number> {
  try {
    return Number((await tel.execute(`SELECT count(*) AS n FROM ${table} WHERE ${where}`)).rows[0].n);
  } catch {
    return 0; // the table is created on the telemetry client's first use
  }
}

/** usage_ledger keeps one row per (day, reader) and counts calls on it. */
async function ledgerCalls(reader: string): Promise<number> {
  try {
    const r = await tel.execute({ sql: "SELECT coalesce(sum(calls), 0) AS n FROM usage_ledger WHERE reader = ?", args: [reader] });
    return Number(r.rows[0].n);
  } catch {
    return 0;
  }
}

const { spotifyClient } = await import("@/lib/spotify");
const { ownerStore, ownerUid } = await import("./owner-store");
const store = ownerStore();

// Lane 71710 (converge/final): this file's two cron-tick cases drove main's single-owner
// /api/cron/sync through setHarvestGate; production's tick (sync/tick.ts) replaced that route and
// the gate. What they held, a Spotify call's api_log row and a ledger row riding after(), is the
// client's and db.ts's afterResponse, which the cases below and the no-bare-void check still pin.

describe("telemetry writes run after the response", () => {
  beforeEach(async () => {
    pending.tasks = [];
    pending.outsideRequest = false;
    await settle();
    await drainAfter();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("a Spotify call's api_log row is deferred to after() and lands when it drains", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ id: "me" }), { status: 200 }));
    const sp = spotifyClient(ownerUid(), { uid: ownerUid(), accessToken: "t" }, false, "cron");
    const before = await count("api_log", "source = 'cron'");

    await sp.resources.me(); // the handler returns here
    await settle();
    expect(await count("api_log", "source = 'cron'")).toBe(before);

    await drainAfter();
    expect(await count("api_log", "source = 'cron'")).toBe(before + 1);
  });

  it("a ledgered read's usage_ledger row is deferred to after() and lands when it drains", async () => {
    const before = await ledgerCalls("day_strip");

    await store.getDailyStats(0, 14);
    await settle();
    expect(await ledgerCalls("day_strip")).toBe(before);

    await drainAfter();
    expect(await ledgerCalls("day_strip")).toBe(before + 1);
  });

  it("a cost linear in history size (size lookup included) is deferred to after()", async () => {
    const before = await ledgerCalls("alltime_list");

    await store.getAllTimePlays(10);
    await settle();
    expect(await ledgerCalls("alltime_list")).toBe(before);

    await drainAfter();
    expect(await ledgerCalls("alltime_list")).toBe(before + 1);
  });

  it("no telemetry call is left on the bare `void` pattern", async () => {
    const { execFileSync } = await import("node:child_process");
    const pattern = String.raw`void (store\.)?(logSpotifyRequest|ledgerAdd|ledgerSyncCall|recordClientMetrics)\(|void modeledPlaysCount\(`;
    let out = "";
    try {
      out = execFileSync("grep", ["-rnE", pattern, "src"], { encoding: "utf8" });
    } catch (e) {
      if ((e as { status?: number }).status !== 1) throw e; // 1 = no match
    }
    expect(out).toBe("");
  });

  it("outside a request scope the write still runs, right away", async () => {
    pending.outsideRequest = true;
    const before = await ledgerCalls("day_strip");
    await store.getDailyStats(0, 14);
    await settle();
    expect(pending.tasks).toHaveLength(0);
    expect(await ledgerCalls("day_strip")).toBe(before + 1);
  });

  it("the telemetry write never throws into the caller", async () => {
    const { afterResponse } = await import("@/lib/after-response");
    pending.outsideRequest = true;
    expect(() => afterResponse(() => Promise.reject(new Error("store down")))).not.toThrow();
    pending.outsideRequest = false;
    afterResponse(() => Promise.reject(new Error("store down")));
    await expect(drainAfter()).resolves.toBeUndefined();
  });
});
