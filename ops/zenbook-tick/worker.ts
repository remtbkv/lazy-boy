// The Lazy Boy tick worker on the Zenbook (design c "with leased credentials", lane 71781 §4c and
// §6; lane 71797). Once a minute it runs the same runTick that /api/cron/sync runs on Vercel
// (src/lib/sync/tick.ts), with deps.ts's dependencies: the app database through handoff.ts's
// workerQueue, each claimed user's store through tick-deps.ts storeForClaimed, and the users'
// tokens from Vercel's lease (lease-client.ts). Vercel's route stays as its standby
// (handoff.ts): when this process stops, every user is served again within 5 minutes.
//
// What it holds: TICK_SECRET, read once from the environment and deleted from it, and in memory
// only the leased 2-hour store token, the telemetry token and each user's current access token.
// It refuses to start when any Vercel-only secret is in its environment (FORBIDDEN_ENV).
//
// Rule 1 of 71781 §4c, in `once`: no tick unless the lease answered (the store token held, the
// expiring access tokens renewed), the clock is within 5 s of Vercel's Date header, and the last
// Spotify call got an answer (else a probe of api.spotify.com must). Rule 2 is handoff.ts's.
// The log line per tick carries step codes and counts, never a uid, a trigger or a play count.
import { setStoreAuth } from "@/lib/store-fetch";
import { runTick, type TickDeps } from "@/lib/sync/tick";
import { LeaseClient, LeaseError } from "./lease-client";
import { WorkerNet } from "./net-watch";

/** Secrets that stay on Vercel. The worker exits at start when its environment holds any. */
export const FORBIDDEN_ENV = [
  "TOKEN_KEYS",
  "TURSO_AUTH_TOKEN",
  "TURSO_PLATFORM_TOKEN",
  "TELEMETRY_AUTH_TOKEN",
  "SPOTIFY_CLIENT_SECRET",
  "AUTH_SECRET",
  "CRON_SECRET",
  "CRON_SECRET_EXT",
] as const;

export const MAX_SKEW_MS = 5_000;
/** Renew access tokens that run out within this before a tick, so steps rarely lease mid-step. */
export const RENEW_AHEAD_MS = 3 * 60_000;
/** How long a tick's after() work may run before the next tick starts without it. */
const AFTER_CAP_MS = 55_000;

export type WorkerConfig = {
  leaseUrl: string;
  /** TELEMETRY_DATABASE_URL: the telemetry token goes to this URL's requests only. */
  telemetryUrl: string | null;
  cadenceMs: number;
};

/** The worker's configuration and its one secret, or every problem found (names only, never a
 *  value). */
export function readConfig(env: Record<string, string | undefined>): { config: WorkerConfig; secret: string } {
  const problems: string[] = [];
  for (const k of FORBIDDEN_ENV) if (env[k]) problems.push(`${k} is set: it stays on Vercel`);
  if (env.VERCEL_ENV) problems.push("VERCEL_ENV is set: the worker never applies a schema step");
  if (env.LB_TICK_WORKER !== "1") problems.push("LB_TICK_WORKER must be 1");
  const secret = env.TICK_SECRET ?? "";
  if (secret.length < 32) problems.push("TICK_SECRET is unset or shorter than 32 characters");
  const leaseUrl = env.LB_LEASE_URL ?? "";
  if (!leaseUrl.startsWith("https://")) problems.push("LB_LEASE_URL must be https://");
  for (const k of ["APP_DATABASE_URL", "TURSO_DATABASE_URL", "STORE_URL_TEMPLATE", "TELEMETRY_DATABASE_URL"]) {
    if (!env[k]) problems.push(`${k} is unset`);
  }
  if (env.TURSO_DATABASE_URL && !env.TURSO_DATABASE_URL.startsWith("https://")) problems.push("TURSO_DATABASE_URL must be https://");
  const cadenceMs = Number(env.LB_TICK_EVERY_MS ?? 60_000);
  if (!Number.isFinite(cadenceMs) || cadenceMs < 46_000) problems.push("LB_TICK_EVERY_MS must be at least 46000 (the stamp's 45 s window)");
  if (problems.length) throw new Error(`tick worker config: ${problems.join("; ")}`);
  return { config: { leaseUrl, telemetryUrl: env.TELEMETRY_DATABASE_URL ?? null, cadenceMs }, secret };
}

/** Which bearer a store request carries: the telemetry token to the telemetry store, the leased
 *  store token to Turso's hosts, nothing anywhere else. */
export function storeAuthFor(lease: Pick<LeaseClient, "storeToken" | "telemetryToken">, telemetryUrl: string | null) {
  return (url: string): string | null => {
    if (telemetryUrl && url.startsWith(telemetryUrl)) return lease.telemetryToken();
    let host = "";
    try {
      host = new URL(url).hostname;
    } catch {
      return null;
    }
    return host.endsWith(".turso.io") ? lease.storeToken() : null;
  };
}

export type OnceResult =
  | { ran: false; reason: "lease" | "secret-refused" | "signups" | "clock" | "spotify" }
  | { ran: true; status: number; skipped?: string; alarm?: string; codes: Record<string, number>; after: boolean };

export class TickWorker {
  constructor(
    private readonly o: {
      lease: LeaseClient;
      net: WorkerNet;
      /** One tick's deps; `signups` and `friendsLinking` are Vercel's, from the lease reply. */
      deps: (after: TickDeps["after"], signups: "owner" | "invite", friendsLinking: boolean) => TickDeps;
      /** Any HTTP answer from Spotify's API host: true. */
      probeSpotify: () => Promise<boolean>;
      log?: (line: string) => void;
    },
  ) {}

  private log(line: string): void {
    (this.o.log ?? console.log)(line);
  }

  async once(): Promise<OnceResult> {
    const { lease, net } = this.o;
    try {
      await lease.ensureStore();
      await lease.refresh(lease.expiringWithin(RENEW_AHEAD_MS));
    } catch (e) {
      const refused = e instanceof LeaseError && e.status === 401;
      this.log(`[worker] no tick: ${refused ? "the lease refused TICK_SECRET" : "the lease failed"} (${e instanceof Error ? e.message : "error"})`);
      return { ran: false, reason: refused ? "secret-refused" : "lease" };
    }
    // The claim runs under Vercel's SIGNUPS, as the lease named it; the Zenbook's own environment
    // could say otherwise and serve only Rem (lane 71798, finding 1). A lease that named none: no tick.
    const signups = lease.signups;
    if (!signups) {
      this.log("[worker] no tick: the lease named no SIGNUPS");
      return { ran: false, reason: "signups" };
    }
    if (lease.skewMs === null || Math.abs(lease.skewMs) > MAX_SKEW_MS) {
      this.log(`[worker] no tick: clock off by ${lease.skewMs === null ? "an unknown amount" : `${Math.round(lease.skewMs)} ms`}`);
      return { ran: false, reason: "clock" };
    }
    if (!net.spotifyReachable() && !(await this.o.probeSpotify().catch(() => false))) {
      this.log("[worker] no tick: api.spotify.com does not answer");
      return { ran: false, reason: "spotify" };
    }

    const later: Promise<unknown>[] = [];
    const r = await runTick(this.o.deps((w) => void later.push(w), signups, lease.friendsLinking), null);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const capped = await Promise.race([
      Promise.allSettled(later).then(() => false),
      new Promise<boolean>((res) => (timer = setTimeout(() => res(true), AFTER_CAP_MS))),
    ]);
    clearTimeout(timer);
    const codes: Record<string, number> = {};
    for (const s of r.detail?.steps ?? []) codes[s.outcome] = (codes[s.outcome] ?? 0) + 1;
    const body = r.body as { skipped?: string; error?: string };
    const out: OnceResult = {
      ran: true,
      status: r.status,
      ...(body.skipped ? { skipped: body.skipped } : {}),
      ...(r.status !== 200 && body.error ? { alarm: body.error } : {}),
      codes,
      after: capped,
    };
    this.log(`[worker] tick ${JSON.stringify(out)}`);
    return out;
  }
}

/** Any answer from Spotify's API host proves the network (rule 1); no bearer is sent. */
export async function probeSpotify(doFetch: typeof fetch = fetch): Promise<boolean> {
  try {
    await doFetch("https://api.spotify.com/v1/", { method: "GET", cache: "no-store", signal: AbortSignal.timeout(5_000) });
    return true;
  } catch {
    return false;
  }
}

/** Wire the live worker: the secret out of the environment, the fetch watched, the store bearer
 *  hook set. `makeDeps` is deps.ts's workerTickDeps over the lease and the watch. */
export function liveWorker(
  env: Record<string, string | undefined>,
  makeDeps: (o: { lease: LeaseClient; net: WorkerNet; after: TickDeps["after"]; signups: "owner" | "invite"; friendsLinking: boolean }) => TickDeps,
): { worker: TickWorker; config: WorkerConfig } {
  const { config, secret } = readConfig(env);
  delete env.TICK_SECRET;
  const lease = new LeaseClient({ url: config.leaseUrl, secret });
  const net = new WorkerNet(() => lease.lastFailAt);
  globalThis.fetch = net.wrap(globalThis.fetch.bind(globalThis)) as typeof fetch;
  setStoreAuth(storeAuthFor(lease, config.telemetryUrl));
  const worker = new TickWorker({ lease, net, deps: (after, signups, friendsLinking) => makeDeps({ lease, net, after, signups, friendsLinking }), probeSpotify: () => probeSpotify() });
  return { worker, config };
}

/** One tick per `cadenceMs` until `stopping()`; a tick never overlaps the next. */
export async function runForever(worker: TickWorker, cadenceMs: number, stopping: () => boolean): Promise<void> {
  while (!stopping()) {
    const started = Date.now();
    await worker.once().catch((e) => console.error(`[worker] tick threw: ${e instanceof Error ? e.message : "error"}`));
    const wait = Math.max(1_000, cadenceMs - (Date.now() - started));
    for (let waited = 0; waited < wait && !stopping(); waited += 1_000) await new Promise((r) => setTimeout(r, Math.min(1_000, wait - waited)));
  }
}
