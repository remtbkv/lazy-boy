// The site moved from lazy-spotify.vercel.app to lazyboy-music.vercel.app (Rem, Dec 21, 2026) and the
// two cron-job.org jobs kept the old host: every ping and health check answered 404 and the alarm went
// quiet. The daily chore now points each job at AUTH_URL's host when it names another *.vercel.app host.
import { describe, expect, it, vi, afterEach } from "vitest";

vi.mock("server-only", () => ({}));
import { ensureCronJobsEnabled } from "@/lib/cronjob-jobs";

type Job = { url: string; enabled: boolean };

function fakeCronJobOrg(jobs: Record<string, Job>) {
  const patches: { id: string; body: unknown }[] = [];
  const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const id = String(input).split("/").pop()!;
    if (init?.method === "PATCH") {
      const body = JSON.parse(String(init.body));
      patches.push({ id, body });
      Object.assign(jobs[id], body.job);
      return new Response("{}", { status: 200 });
    }
    return new Response(JSON.stringify({ jobDetails: jobs[id] }), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return patches;
}

const ENV = { CRONJOB_API_KEY: "k", CRONJOB_JOB_IDS: "1,2", AUTH_URL: "https://lazyboy-music.vercel.app" };

afterEach(() => vi.unstubAllGlobals());

describe("cron-job.org jobs follow the site's host", () => {
  it("moves a job on an old vercel.app host to AUTH_URL's host, keeping path and query", async () => {
    const jobs = {
      "1": { url: "https://lazy-spotify.vercel.app/api/cron/health", enabled: true },
      "2": { url: "https://lazy-spotify.vercel.app/api/cron/sync?x=1", enabled: false },
    };
    const patches = fakeCronJobOrg(jobs);
    const out = await ensureCronJobsEnabled(ENV);
    expect(out).toEqual({ "1": "moved", "2": "moved" });
    expect(jobs["1"]).toEqual({ url: "https://lazyboy-music.vercel.app/api/cron/health", enabled: true });
    expect(jobs["2"]).toEqual({ url: "https://lazyboy-music.vercel.app/api/cron/sync?x=1", enabled: true });
    expect(patches).toHaveLength(2);
  });

  it("leaves a job on the right host alone and still re-enables a disabled one", async () => {
    const jobs = {
      "1": { url: "https://lazyboy-music.vercel.app/api/cron/health", enabled: true },
      "2": { url: "https://lazyboy-music.vercel.app/api/cron/sync", enabled: false },
    };
    const patches = fakeCronJobOrg(jobs);
    expect(await ensureCronJobsEnabled(ENV)).toEqual({ "1": "already-on", "2": "enabled" });
    expect(patches).toEqual([{ id: "2", body: { job: { enabled: true } } }]);
  });

  it("never moves a job on a host that is not *.vercel.app, and never moves without AUTH_URL", async () => {
    const jobs = {
      "1": { url: "https://example.com/ping", enabled: true },
      "2": { url: "https://lazy-spotify.vercel.app/api/cron/sync", enabled: true },
    };
    const patches = fakeCronJobOrg(jobs);
    expect(await ensureCronJobsEnabled({ ...ENV, AUTH_URL: undefined })).toEqual({ "1": "already-on", "2": "already-on" });
    expect(await ensureCronJobsEnabled(ENV)).toEqual({ "1": "already-on", "2": "moved" });
    expect(patches.map((p) => p.id)).toEqual(["2"]);
    expect(jobs["1"].url).toBe("https://example.com/ping");
  });
});
