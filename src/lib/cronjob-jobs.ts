// Re-enabling the two cron-job.org jobs (PLAN.md §7.10-7.11): the every-2-minute pinger and the
// hourly health check. cron-job.org disables a job after a run of failed executions, and its
// failure e-mail is the alarm, so a disabled health job would silence every alarm after the first.
// The daily chores look at each job and enable it if cron-job.org turned it off; the e-mail that
// came with the disable has already gone out. CRONJOB_API_KEY and CRONJOB_JOB_IDS (comma-separated
// job ids) in Production; either unset, it does nothing. It never throws.
// A job on another *.vercel.app host than AUTH_URL's is moved to AUTH_URL's host (path and query
// kept) and enabled: the site moved to lazyboy-music.vercel.app on Dec 21, 2026, both jobs kept
// lazy-spotify.vercel.app, and every ping and health check answered 404.
import "server-only";

const API = "https://api.cron-job.org";

export type JobOutcome = "enabled" | "moved" | "already-on" | "error";

/** The job's URL on AUTH_URL's host, or null when it needs no move (or must not be moved). */
function movedUrl(jobUrl: unknown, authUrl: string | undefined): string | null {
  try {
    if (typeof jobUrl !== "string" || !authUrl) return null;
    const site = new URL(authUrl).host;
    const u = new URL(jobUrl);
    if (u.host === site || !u.host.endsWith(".vercel.app") || !site.endsWith(".vercel.app")) return null;
    u.host = site;
    return u.toString();
  } catch {
    return null;
  }
}

export async function ensureCronJobsEnabled(env: Record<string, string | undefined> = process.env): Promise<Record<string, JobOutcome> | "skipped"> {
  const key = env.CRONJOB_API_KEY;
  const ids = (env.CRONJOB_JOB_IDS ?? "").split(",").map((s) => s.trim()).filter((s) => /^[0-9]+$/.test(s));
  if (!key || ids.length === 0) return "skipped";
  const auth = { Authorization: `Bearer ${key}` };
  const out: Record<string, JobOutcome> = {};
  for (const id of ids) {
    try {
      const res = await fetch(`${API}/jobs/${id}`, { headers: auth, cache: "no-store", signal: AbortSignal.timeout(8000) });
      if (!res.ok) {
        console.error(`[cronjob] job ${id}: check failed ${res.status}`);
        out[id] = "error";
        continue;
      }
      const details = (await res.json())?.jobDetails;
      const url = movedUrl(details?.url, env.AUTH_URL);
      if (details?.enabled && !url) {
        out[id] = "already-on";
        continue;
      }
      const patch = await fetch(`${API}/jobs/${id}`, {
        method: "PATCH",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ job: url ? { url, enabled: true } : { enabled: true } }),
        cache: "no-store",
        signal: AbortSignal.timeout(8000),
      });
      if (!patch.ok) console.error(`[cronjob] job ${id}: ${url ? "move" : "enable"} failed ${patch.status}`);
      out[id] = patch.ok ? (url ? "moved" : "enabled") : "error";
    } catch {
      out[id] = "error";
    }
  }
  return out;
}
