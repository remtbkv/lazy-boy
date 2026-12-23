// Lane 71797, design c unit 2: the worker (ops/zenbook-tick). Known answers:
//   - the shared tick against fakes (dry-run.ts): two users' steps ok, each user's calls with their
//     own token, each store only its own plays, one lease for the store and one for both tokens,
//     worker_at read alive by the standby's rule, no daily chores;
//   - 71781 §4c rule 1: no tick, and no claim, when the lease fails or refuses the secret, when the
//     clock is over 5 s off Vercel's Date header, or when Spotify does not answer;
//   - the config: every Vercel-only secret in the environment refuses the start, by name only;
//     the bearer hook sends the store token to Turso's hosts alone;
//   - the bundle: build.mjs builds dist/worker.mjs with no Next, Auth.js, auth.ts or native
//     libsql in it, and that file's --dry-run passes in a plain Node process.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mintUid } from "@/lib/identity";
import { fakeLease, memoryQueue, memoryStore, runDryRun } from "../ops/zenbook-tick/dry-run";
import { workerTickDeps } from "../ops/zenbook-tick/deps";
import { LeaseClient } from "../ops/zenbook-tick/lease-client";
import { WorkerNet } from "../ops/zenbook-tick/net-watch";
import { FORBIDDEN_ENV, readConfig, storeAuthFor, TickWorker } from "../ops/zenbook-tick/worker";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the shared tick against fakes", () => {
  it("the dry run's checks all pass", async () => {
    const r = await runDryRun();
    expect(r.checks).toEqual(Object.fromEntries(Object.keys(r.checks).map((k) => [k, true])));
    expect(r.pass).toBe(true);
  });
});

describe("rule 1: the worker claims nobody unless its lease, clock and network answer", () => {
  function setup(o: { refuse?: boolean; dateOffsetMs?: number; leaseDown?: boolean; spotifyUp?: boolean } = {}) {
    const uid = mintUid("aaaaaaaaaaaa");
    const mq = memoryQueue([{ uid, isAdmin: true }], Date.now());
    const lease0 = fakeLease(() => Date.now() + (o.dateOffsetMs ?? 0), { refuse: o.refuse });
    const leaseFetch = o.leaseDown ? vi.fn(async () => Promise.reject(new TypeError("fetch failed"))) : lease0.fetch;
    const lease = new LeaseClient({ url: "https://v.example/l", secret: "s".repeat(32), fetch: leaseFetch });
    const net = new WorkerNet(() => lease.lastFailAt);
    const claim = vi.spyOn(mq.queue, "claimDueUsers");
    const probe = vi.fn(async () => o.spotifyUp ?? true);
    const worker = new TickWorker({
      lease,
      net,
      probeSpotify: probe,
      log: () => {},
      deps: (after, signups) => workerTickDeps({ tokenFor: (u) => lease.tokenFor(u), net, after, signups, queue: mq.queue, storeFor: () => memoryStore().store, budgetMode: async () => "normal" }),
    });
    return { worker, claim, net, probe, mq };
  }

  it("a refused secret: no tick, no claim", async () => {
    const s = setup({ refuse: true });
    expect(await s.worker.once()).toEqual({ ran: false, reason: "secret-refused" });
    expect(s.claim).not.toHaveBeenCalled();
  });

  it("no answer from the lease: no tick, no claim", async () => {
    const s = setup({ leaseDown: true });
    expect(await s.worker.once()).toEqual({ ran: false, reason: "lease" });
    expect(s.claim).not.toHaveBeenCalled();
  });

  it("a clock 6 s off Vercel's: no tick; 2 s off: the tick runs", async () => {
    const off = setup({ dateOffsetMs: 6_000 });
    expect(await off.worker.once()).toEqual({ ran: false, reason: "clock" });
    expect(off.claim).not.toHaveBeenCalled();
    const near = setup({ dateOffsetMs: 2_000 });
    expect((await near.worker.once()).ran).toBe(true);
    expect(near.claim).toHaveBeenCalledTimes(1);
  });

  it("the last Spotify call got no answer: a probe decides", async () => {
    const down = setup({ spotifyUp: false });
    down.net.spotifyFailAt = Date.now();
    expect(await down.worker.once()).toEqual({ ran: false, reason: "spotify" });
    expect(down.claim).not.toHaveBeenCalled();
    const back = setup({ spotifyUp: true });
    back.net.spotifyFailAt = Date.now();
    expect((await back.worker.once()).ran).toBe(true);
    expect(back.probe).toHaveBeenCalledTimes(1);
  });
});

describe("the config", () => {
  const good = {
    LB_TICK_WORKER: "1",
    TICK_SECRET: "k".repeat(43),
    LB_LEASE_URL: "https://lazy.example/api/cron/lease",
    APP_DATABASE_URL: "https://lazyboy-app-x.turso.io",
    TURSO_DATABASE_URL: "https://lazyboy-x.turso.io",
    STORE_URL_TEMPLATE: "https://{db}-x.turso.io",
    TELEMETRY_DATABASE_URL: "http://127.0.0.1:8090",
  };

  it("starts on the worker's own settings", () => {
    expect(readConfig(good)).toEqual({ config: { leaseUrl: good.LB_LEASE_URL, telemetryUrl: good.TELEMETRY_DATABASE_URL, cadenceMs: 60_000 }, secret: good.TICK_SECRET });
  });

  it("refuses to start beside any Vercel-only secret, naming it and never printing a value", () => {
    for (const k of FORBIDDEN_ENV) {
      expect(() => readConfig({ ...good, [k]: "do-not-print-me" }), k).toThrow(new RegExp(`${k} is set`));
      expect(() => readConfig({ ...good, [k]: "do-not-print-me" })).not.toThrow(/do-not-print-me/);
    }
    expect(() => readConfig({ ...good, VERCEL_ENV: "production" })).toThrow(/VERCEL_ENV/);
    expect(() => readConfig({ ...good, TICK_SECRET: "short" })).toThrow(/TICK_SECRET/);
    expect(() => readConfig({ ...good, LB_TICK_EVERY_MS: "30000" })).toThrow(/46000/);
  });

  it("the store token goes to Turso's hosts only, the telemetry token to the telemetry store only", () => {
    const auth = storeAuthFor({ storeToken: () => "store", telemetryToken: () => "tele" }, "http://127.0.0.1:8090");
    expect(auth("https://lb-u-aaaaaaaaaaaa-remtbkv.aws-us-east-1.turso.io/v2/pipeline")).toBe("store");
    expect(auth("http://127.0.0.1:8090/v2/pipeline")).toBe("tele");
    expect(auth("https://api.spotify.com/v1/me/player")).toBeNull();
    expect(auth("https://evil.example/?x=.turso.io")).toBeNull();
    expect(auth("https://lazy-spotify.vercel.app/api/cron/lease")).toBeNull();
  });
});

describe("the bundle", () => {
  it("builds with nothing Vercel-only in it, and its --dry-run passes in plain Node", { timeout: 120_000 }, () => {
    const root = path.resolve(__dirname, "..");
    const out = path.join(mkdtempSync(path.join(tmpdir(), "lb-tick-")), "worker.mjs");
    const build = spawnSync(process.execPath, [path.join(root, "ops/zenbook-tick/build.mjs"), out], { cwd: root, encoding: "utf8" });
    expect(build.status, build.stderr).toBe(0);
    expect(build.stdout).toMatch(/none Vercel-only/);
    const run = spawnSync(process.execPath, [out, "--dry-run"], { cwd: path.dirname(out), encoding: "utf8", env: { PATH: process.env.PATH ?? "" } as unknown as NodeJS.ProcessEnv });
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(JSON.parse(run.stdout).pass).toBe(true);
    // Hermetic: the dry run leaves nothing in its working directory. The Spotify client's log
    // write once fell back to db.ts's file store and made `data/` there (lane 71797, on the Zenbook).
    expect(readdirSync(path.dirname(out))).toEqual(["worker.mjs"]);
  });
});
