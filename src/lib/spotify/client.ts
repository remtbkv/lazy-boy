// Low-level Spotify HTTP client. The single place that talks to api.spotify.com.
// Owns: auth header, JSON, pagination, 429/Retry-After backoff. No domain logic here.

import type { Paging } from "./types";
import { countRpCall, extendCooldown } from "@/lib/app-db";
import { quotaDay } from "@/lib/brake";
import { telemetryHeld } from "@/lib/budget/telemetry-queue";
import { getApiLogSummary, logSpotifyRequest } from "@/lib/db";
import { reportIsolation } from "@/lib/isolation";
import { afterResponse } from "@/lib/after-response";

const BASE = "https://api.spotify.com/v1";
const MAX_RETRIES = 3;
// A network error or a 10 s timeout on a GET: a patient client sends it again up to MAX_RETRIES
// times, a fast one once (4 sends took 43 s, against "fail fast" below), and nobody re-sends a
// recently-played read: each send counts against the app's scarce daily quota, and the tick
// harvests again two minutes on (lane 71805, audit 71804 F4).
const FAST_TRANSIENT_RETRIES = 1;
// 429 handling depends on who's calling. Interactive paths (opening a playlist,
// walking the queue to save it, now-playing) must FAIL FAST and let the UI degrade — never
// hang for minutes. Background bulk work (cleaning a playlist scans the whole
// library) opts into "patient" mode to ride out throttling and finish, and so does
// Save queue's playlist write after the walk, the only copy of the songs it skipped, and its
// volume restore after the walk, which otherwise leaves the device muted.
// Per-wait caps bound how long any single wait can be.
const RATE_LIMIT_RETRIES = { fast: 3, patient: 12 };
const RETRY_AFTER_CAP_S = { fast: 5, patient: 30 };
// Spotify 403s both transiently (burst) and permanently (e.g. reading another user's
// playlist items while the app is in development mode). We can't tell them apart from
// the response, so retry only ONCE — enough to ride out a transient blip, but a real
// "forbidden" fails fast instead of burning calls and stalling the page.
const FORBIDDEN_RETRIES = 1;
// When Spotify's Retry-After is larger than this (seconds), it's a long ban, not a brief
// burst throttle — stop retrying immediately instead of hammering a banned endpoint.
const HARD_BAN_S = 120;
// A long ban is persisted so other serverless invocations back off too, but capped so we
// re-probe within a bounded window rather than staying dark for the full multi-hour wait
// Spotify sometimes demands. One probe per this interval can't sustain a ban.
const PERSIST_COOLDOWN_CAP_MS = 30 * 60 * 1000;
// A patient caller sleeps out a window with up to this left when it checks (a cap per window),
// else bails like an interactive one — sleeping minutes in a serverless invocation helps nobody.
const PATIENT_MAX_COOLDOWN_WAIT_MS = 2 * 60 * 1000;

export class SpotifyError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "SpotifyError";
    this.status = status;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Shared cooldown across ALL Spotify requests (module-scoped). When Spotify rate-limits (a
// 429, seconds long), every request — polls, syncs, page loads — should back off, not keep
// hammering: that's how a brief throttle turns into a long block. A 429 sets this window;
// other requests check it first and wait out a short one (up to 5 s interactive, 2 min
// patient/bulk work), failing fast past that, instead of all of them retrying into the
// throttle at once. The 30-second limit is per app, so this one is app-wide (multi-user
// PLAN §7.8).
let cooldownUntil = 0;

// A long ban is a different animal: a QUOTA_EXCEEDED (the 429 body's `reason`), or any 429
// whose Retry-After is past HARD_BAN_S. Spotify hands those out per endpoint family, so it
// cools only its BUCKET (PLAN §4.3, 01c S4): a recently-played ban must not stop the player
// probe the tick runs on, or the library scans. `/me` was banned beside recently-played in
// August and is treated as the same bucket (§7.1). Module-scoped here, persisted to the app
// database's `cooldown:<bucket>` for other invocations (the cron's claim reads it).
export type Bucket = "recently-played" | "player" | "library";
const bucketUntil = new Map<Bucket, number>();

/** Which quota bucket a request path falls in. */
export function bucketOf(path: string): Bucket {
  let p = path;
  try {
    p = path.startsWith("http") ? new URL(path).pathname.replace(/^\/v1/, "") : path.split("?")[0];
  } catch {
    /* keep the raw path */
  }
  if (p === "/me/player/recently-played" || p === "/me") return "recently-played";
  if (p.startsWith("/me/player")) return "player";
  return "library";
}

/** How long this instance's cooldown on the player has left (0 = none): the app-wide rate
 *  limit or the player bucket's ban, whichever is longer. /api/now-playing turns it into the
 *  Retry-After its poller backs off by. */
export function spotifyCooldownMs(): number {
  return Math.max(0, cooldownUntil - Date.now(), (bucketUntil.get("player") ?? 0) - Date.now());
}

/** The 429 body's `reason` (`{"error":{"status":429,"message":…,"reason":"QUOTA_EXCEEDED"}}`),
 *  which nothing read before Phase 3 (01c S4). Null when the body names none. */
/** One api_log row for a call. Inside a metered record (telemetry-queue.ts, lane 71734 R2) the row
 *  is queued now and rides the meter's flush; otherwise it is written after the response, since a
 *  `void` insert is not sent before the handler returns (after-response.ts; lane 71758 merge). */
function logCall(entry: Parameters<typeof logSpotifyRequest>[0]): void {
  // Held, logSpotifyRequest queues before its first await: no I/O to wait on.
  if (telemetryHeld()) logSpotifyRequest(entry).catch(() => {});
  else afterResponse(() => logSpotifyRequest(entry));
}

function reasonOf(text: string): string | null {
  try {
    const r = (JSON.parse(text) as { error?: { reason?: unknown } })?.error?.reason;
    if (typeof r === "string" && r) return r.slice(0, 64);
  } catch {
    /* not JSON */
  }
  return /QUOTA_EXCEEDED/.test(text) ? "QUOTA_EXCEEDED" : null;
}

// A bearer token, or a getter that returns a currently-valid one. Interactive callers
// pass the request's token (fresh for the request's lifetime); long-running background
// work passes a getter so a token that expires mid-run is refreshed, not used dead.
// The app's tokens name their owner (multi-user PLAN §5.2): a client made for a user
// refuses a token that names anyone else, so a refactor that shares a token, a promise or a
// cache across users fails on its first mixed call instead of acting on another account.
export type OwnedToken = { uid: string; accessToken: string };
export type TokenSource = string | OwnedToken | (() => Promise<string | OwnedToken>);

/** How a client meets a rate limit: `true` rides it out (background bulk work), `false` waits
 *  a few seconds at most (interactive), `"tick"` waits like `false` on the shared cooldown but
 *  never retries a 429 (the cron's step: its next tick is two minutes away and the step has
 *  15 s, so three retries at 5.25 s only turn a rate limit into a timeout, lane 71784 F2). */
export type Patience = boolean | "tick";

/** A paginated read stopped at its caller's deadline: nothing it read is returned. */
export class DeadlineError extends Error {
  constructor(path: string) {
    super(`deadline passed reading ${path}`);
    this.name = "DeadlineError";
  }
}

/** A token handed to a client made for `owner` that names someone else, or no one. */
export class TokenOwnerError extends Error {
  constructor() {
    super("Spotify token does not belong to this user");
    this.name = "TokenOwnerError";
  }
}

export class HttpClient {
  // `patient` = ride out rate limits (background bulk work). Default false so
  // interactive callers fail fast. `noRetry` = the cron's step (Patience "tick"): a 429 is
  // returned at once, with no retry; the shared cooldown is met as an interactive caller meets it.
  private readonly patient: boolean;
  private readonly noRetry: boolean;
  constructor(
    private token: TokenSource,
    patience: Patience = false,
    /** WHO is calling and why — written into api_log per request, so a 429 can be
     *  attributed to its traffic source, not just its endpoint (Rem, 2026-08-16). */
    private source: string = "untagged",
    /** The user this client acts for: every token must name them, and every api_log row
     *  carries them. Null only for a client built without a user (the unit tests). */
    private owner: string | null = null,
    /** The least time between two sends of this client, parallel ones included: a library scan's
     *  pace (lane 71750, 71735 row 7), so no 30 s holds more than 30 000 / paceMs of its calls. */
    private paceMs = 0,
  ) {
    this.patient = patience === true;
    this.noRetry = patience === "tick";
  }

  private nextSendAt = 0;

  /** A 429 is sent again only when the whole wait Spotify asked ends before this time (epoch ms; null = no such
   *  limit); after that it is the answer at once. Sends that are not refused go on up to setDeadline's time
   *  (lane 72760). */
  private resendBy: number | null = null;
  setResendBy(at: number | null): void {
    this.resendBy = at;
  }

  /** No wait or send of this client runs past this time (epoch ms; null = none): a wait that would
   *  end after it answers the rate limit or the error it waited on, the fetch's timeout ends at it,
   *  and a send after it throws DeadlineError. Save queue's one deadline for the whole action, so a
   *  429 after the walk cannot carry the patient waits (a 2-min cooldown, 12 retries) past Vercel's
   *  300-s limit (lane 72734, item 1). */
  private deadline: number | null = null;
  setDeadline(at: number | null): void {
    this.deadline = at;
  }

  /** Waits for this send's slot. The slot is taken before the wait, so callers that arrive
   *  together leave one `paceMs` apart. */
  private async paced(): Promise<void> {
    if (this.paceMs <= 0) return;
    const now = Date.now();
    const at = Math.max(now, this.nextSendAt);
    this.nextSendAt = at + this.paceMs;
    if (at > now) await sleep(at - now);
  }

  private async bearer(): Promise<string> {
    const t = typeof this.token === "function" ? await this.token() : this.token;
    if (this.owner === null) return typeof t === "string" ? t : t.accessToken;
    if (typeof t === "string" || t.uid !== this.owner) {
      await reportIsolation("token-owner", this.owner);
      throw new TokenOwnerError();
    }
    return t.accessToken;
  }

  /** `until`: this one call's own deadline, by setDeadline's rules; the earlier of the two holds. */
  private async raw(
    method: string,
    path: string,
    body?: unknown,
    until?: number,
  ): Promise<Response> {
    const url = path.startsWith("http") ? path : `${BASE}${path}`;
    const endAt = () => Math.min(this.deadline ?? Infinity, until ?? Infinity);
    /** True when a wait of `ms` from now ends before the deadline. */
    const fits = (ms: number) => Date.now() + ms < endAt();
    // The fair-share brake's counter (multi-user PLAN §7.5): every /me call increments its
    // user's count for the quota day, awaited before the call, so a lost write cannot
    // undercount (a re-sent one overcounts, the safe side). /me shares recently-played's
    // bucket; the cron's step counts each harvest's first send itself (sync/step.ts), and every
    // send this loop repeats (a 403's retry, a rate limit's, a network error's) is counted here,
    // since each may reach Spotify. A count that cannot be written (no queue row yet) is logged,
    // never fatal.
    const counted = this.owner !== null && bucketOf(path) === "recently-played" ? this.owner : null;
    let sends = 0;
    let rateLimited = 0; // 429s get their own generous budget
    let transient = 0; // network errors / timeouts
    let forbidden = 0; // 403s — retried once (see FORBIDDEN_RETRIES)
    for (;;) {
      // Respect a global cooldown before sending: don't add to a throttle in progress.
      // Both caller classes bail on a LONG window rather than poking through it: the old
      // patient behavior slept its 30s cap and then SENT ANYWAY — one poke per 30s for the
      // whole ban, the opposite of the "one probe per persist interval" the design claims
      // (audit 2026-08-19, T1.10). Patient callers ride out short throttles (≤2 min) by
      // sleeping in capped slices until the window has actually passed.
      // A paced client waits for its send slot before these checks, so a check is never older
      // than the send it clears (a send that waited its slot after the check could go into a
      // cooldown opened meanwhile; lane 71804's review of 71750), and a cooldown wait takes a
      // new slot when it ends, so sends queued behind it still leave paceMs apart.
      for (;;) {
        await this.paced();
        // A long ban on this request's bucket: fail fast whoever asks; the ban outlasts any
        // useful wait, and a poke can only deepen it.
        const banned = (bucketUntil.get(bucketOf(path)) ?? 0) - Date.now();
        if (banned > 0) throw new SpotifyError(429, "Spotify has paused this endpoint — long cooldown in effect.");
        const cooldown = cooldownUntil - Date.now();
        if (cooldown <= 0) break;
        const capMs = (this.patient ? RETRY_AFTER_CAP_S.patient : RETRY_AFTER_CAP_S.fast) * 1000;
        if (!this.patient && cooldown > capMs) {
          throw new SpotifyError(429, "Spotify is rate-limiting — try again shortly.");
        }
        if (this.patient && cooldown > PATIENT_MAX_COOLDOWN_WAIT_MS + 250) { // + the window's 250 ms pad (a 429's ask + 250)
          throw new SpotifyError(429, "Spotify is rate-limiting — long cooldown in effect.");
        }
        if (!fits(Math.min(cooldown, capMs) + 250)) {
          throw new SpotifyError(429, "Spotify is rate-limiting — try again shortly.");
        }
        await sleep(Math.min(cooldown, capMs) + 250);
      }
      // Outside the try: a token that names someone else is not a network error to retry.
      const bearer = await this.bearer();
      // A token getter takes real time: another request's 429 may have opened a window meanwhile,
      // the shared one or a long ban on this request's bucket (70972-1, its bucket half since the
      // converge: a long ban no longer sets the shared window). The loop's top answers either.
      if (cooldownUntil > Date.now() || (bucketUntil.get(bucketOf(path)) ?? 0) > Date.now()) continue;
      if (counted !== null && (sends > 0 || !path.includes("recently-played"))) {
        await countRpCall(counted, quotaDay(Date.now())).catch((e) => console.error(`[spotify] brake count: ${String(e)}`));
      }
      if (Date.now() >= endAt()) throw new DeadlineError(path);
      sends++;
      let res: Response;
      try {
        res = await fetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${bearer}`,
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          cache: "no-store",
          // Fail fast instead of hanging a request (and anything awaiting it).
          signal: AbortSignal.timeout(Math.min(10000, endAt() - Date.now())),
        });
      } catch (e) {
        // Log the failed attempt too (network error / timeout), then retry or surface it.
        logCall({ method, path, status: 0, retryAfter: null, source: this.source, uid: this.owner });
        // Never blind-retry a POST: a timeout doesn't mean Spotify didn't apply it, and
        // POSTs here aren't idempotent (add items again = duplicate tracks; create
        // playlist again = a second playlist; next/previous again = double skip).
        // Player PUTs aren't idempotent either: a re-sent /me/player/play restarts the
        // track from 0, a re-sent seek yanks the head back (audit 2026-08-19, T2.11).
        // Everything else (GET, playlist PUT/DELETE) is safe to re-send.
        const playerMutation = method !== "GET" && path.startsWith("/me/player");
        const transientMax = path.includes("recently-played") ? 0 : this.patient ? MAX_RETRIES : FAST_TRANSIENT_RETRIES;
        if (method !== "POST" && !playerMutation && transient < transientMax && fits((transient + 1) * 500)) {
          transient++;
          await sleep(transient * 500);
          continue;
        }
        throw e;
      }

      // Record every outgoing call so a 429 can be analysed after the fact. Fire-and-forget
      // (the DB write must never slow a Spotify request).
      // `Number(x) || null` read "Retry-After: 0" as null; 0 is a real (immediate-retry)
      // answer and now passes through. HTTP-date forms still parse to NaN → null ("no
      // answer" → 1s default) — accepted: Spotify sends seconds, and date arithmetic here
      // isn't worth the surface (audit T2.11; wording fixed per wave-3 review, O1).
      // Empty/whitespace headers must read as "no answer" too — Number("") is 0, which the
      // 429 branch would treat as "retry immediately" (wave-2 adversarial review, finding I).
      const retryHeader = res.status === 429 ? res.headers.get("Retry-After") : null;
      const retryParsed =
        retryHeader === null || retryHeader.trim() === "" ? NaN : Number(retryHeader);
      // Negative values are junk, not an answer — they used to zero out both the sleep
      // floor and the shared cooldown (wave-3 independent suite, G).
      const rawRetryAfter = Number.isFinite(retryParsed) && retryParsed >= 0 ? retryParsed : null;
      // A 429's reason, read from a copy so the caller still gets the body (PLAN §4.3: api_log
      // + reason, which is how §7.9 finds out how the quota is counted).
      const reason = res.status === 429 ? reasonOf(await res.clone().text().catch(() => "")) : null;
      logCall({ method, path, status: res.status, retryAfter: rawRetryAfter, source: this.source, uid: this.owner, reason });

      // Rate limited: respect Retry-After (capped per-wait) and retry. Interactive
      // callers give up quickly (UI degrades); patient callers ride it out; the cron's step
      // returns the first 429 (the cooldown below is still set).
      const rlMax = this.noRetry ? 0 : this.patient ? RATE_LIMIT_RETRIES.patient : RATE_LIMIT_RETRIES.fast;
      const rlCap = this.patient ? RETRY_AFTER_CAP_S.patient : RETRY_AFTER_CAP_S.fast;
      if (res.status === 429) {
        const retryAfter = Math.min(rawRetryAfter ?? 1, rlCap);
        const longBan = reason === "QUOTA_EXCEEDED" || (rawRetryAfter ?? 0) > HARD_BAN_S;
        // A rate limit: make every other request back off too, not just this one. The shared
        // window uses Spotify's ACTUAL ask (bounded at 30 min), not the per-wait retry cap —
        // capping the cooldown at 5s for a 60s demand kept traffic flowing into the throttle
        // for the whole 5–120s band (audit 2026-08-19, T2.11). A long ban is its bucket's
        // alone (below).
        const askMs = Math.min((rawRetryAfter ?? 1) * 1000, PERSIST_COOLDOWN_CAP_MS);
        if (!longBan) cooldownUntil = Math.max(cooldownUntil, Date.now() + askMs + 250);
        // On the first 429 of this call, log how hard we were hitting Spotify just before
        // it throttled — the data we use to learn where the real limit is.
        if (rateLimited === 0) {
          void getApiLogSummary()
            .then((s) => {
              const w = s.windows.map((x) => `${x.seconds}s=${x.calls}`).join(" ");
              console.warn(
                `[spotify] rate-limited on ${method} ${path} — Spotify Retry-After=${rawRetryAfter ?? "?"}s; recent calls ${w}`,
              );
            })
            .catch(() => {});
        }
        // If Spotify is asking us to wait far longer than we'd ever usefully retry (it
        // hands out multi-hour bans when an endpoint is hammered), or says the quota is
        // spent, stop now: more calls can't succeed in any reasonable window and only risk
        // deepening the ban.
        if (longBan) {
          // Persist the backoff so other serverless invocations (cron ticks, on-load
          // polls) honor it — module-scoped state is wiped between invocations, so without
          // this every tick re-pokes the banned endpoint. A QUOTA_EXCEEDED without a usable
          // Retry-After waits the whole cap.
          const bucket = bucketOf(path);
          const untilMs = Date.now() + Math.min(rawRetryAfter === null ? Infinity : rawRetryAfter * 1000, PERSIST_COOLDOWN_CAP_MS);
          bucketUntil.set(bucket, Math.max(bucketUntil.get(bucket) ?? 0, untilMs));
          // AWAITED: this write is the entire cross-invocation mechanism, and a void'd
          // promise right before `return` can be frozen with the invocation on Vercel —
          // the ban then never persists and every tick re-pokes (audit 2026-08-19, T1.10).
          await extendCooldown(bucket, untilMs).catch(() => {});
          console.warn(
            `[spotify] hard ban on ${method} ${path} (${bucket}, ${reason ?? "no reason"}) — Retry-After=${rawRetryAfter}s; persisted cooldown ${Math.round((untilMs - Date.now()) / 60000)}min`,
          );
          return res;
        }
        if (this.resendBy !== null && Date.now() + askMs + 250 >= this.resendBy) return res;
        // A fast caller sleeps at most its cap and then gives up while the window left is over
        // the cap, so a Retry-After over twice the cap can only end in that refusal: return the
        // 429 now instead of after a 5.25 s sleep (lane 71805, audit 71804 F4).
        if (!this.patient && (rawRetryAfter ?? 0) > 2 * rlCap) return res;
        if (rateLimited < rlMax && fits((retryAfter + 0.25) * 1000)) {
          rateLimited++;
          await sleep((retryAfter + 0.25) * 1000);
          continue;
        }
        // Out of retries — return the 429; the cooldown above keeps others off Spotify.
      }
      // 403: one quick retry for a transient blip, then give up (a genuine "forbidden",
      // e.g. another user's playlist in dev mode, won't recover and shouldn't burn calls).
      if (res.status === 403 && forbidden < FORBIDDEN_RETRIES && fits(500)) {
        forbidden++;
        await sleep(500);
        continue;
      }
      return res;
    }
  }

  private async json<T>(method: string, path: string, body?: unknown, until?: number): Promise<T> {
    const res = await this.raw(method, path, body, until);
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new SpotifyError(res.status, text || res.statusText);
    }
    if (res.status === 204) return undefined as T;
    // Player mutations (seek/next/play/pause/queue) can answer 200 with an empty
    // or non-JSON body — an EMPTY body means a bodyless mutation and undefined is right.
    // A NON-EMPTY body that fails to parse is a different animal (an edge error page, a
    // truncated response): silently widening it to undefined surfaced later as a bare
    // TypeError deep in a caller instead of a SpotifyError here (audit 2026-08-19, T2.11).
    const text = await res.text();
    if (!text.trim()) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new SpotifyError(res.status, `non-JSON ${res.status} body from ${method} ${path}`);
    }
  }

  get<T>(path: string, opts: { deadline?: number } = {}): Promise<T> {
    return this.json<T>("GET", path, undefined, opts.deadline);
  }
  post<T>(path: string, body?: unknown): Promise<T> {
    return this.json<T>("POST", path, body);
  }
  put<T>(path: string, body?: unknown): Promise<T> {
    return this.json<T>("PUT", path, body);
  }
  delete<T>(path: string, body?: unknown): Promise<T> {
    return this.json<T>("DELETE", path, body);
  }

  /** One page of a paginated endpoint: `cursor` is the first path or a `next` link Spotify
   *  gave. The cursor to resume from is the page's `next` (null at the end), so a caller with a
   *  budget can stop between pages and carry on later (multi-user PLAN §7.7). */
  async page<T>(cursor: string): Promise<Paging<T>> {
    const page = await this.get<Paging<T>>(cursor);
    if (!page || !Array.isArray(page.items)) {
      throw new SpotifyError(502, `malformed page from ${cursor}`);
    }
    return page;
  }

  /**
   * Follow `next` links to collect every item of a paginated endpoint, page by page from its
   * cursor. `onProgress` reports (collected, total) for long scans (clean playlist);
   * `paceMs` waits between pages, for background reads (PLAN §6.6: a friend's 5,000 likes are
   * 100 pages, and an unpaced burst trips the app-wide rate limit for everyone).
   */
  async getAll<T>(
    firstPath: string,
    onProgress?: (collected: number, total: number) => void,
    opts: { paceMs?: number; deadline?: number } = {},
  ): Promise<T[]> {
    const items: T[] = [];
    let cursor: string | null = firstPath;
    let total = 0;
    // Termination was delegated entirely to Spotify's `next`, and a self-referencing link
    // would loop forever; a cursor already read ends it. There is no page cap: the old one
    // (500 pages, 25,000 items) failed every scan of a longer Liked list.
    const seen = new Set<string>();
    while (cursor) {
      if (seen.has(cursor)) throw new SpotifyError(508, `pagination did not terminate: ${firstPath}`);
      seen.add(cursor);
      // A background read with a deadline (the cron's rescan, multi-user PLAN §7.2 step 4) stops
      // between pages once it has passed, rather than run until the invocation is killed.
      if (opts.deadline !== undefined && Date.now() >= opts.deadline) throw new DeadlineError(firstPath);
      if (opts.paceMs && seen.size > 1) await sleep(opts.paceMs);
      const page: Paging<T> = await this.page<T>(cursor);
      items.push(...page.items);
      total = page.total || total;
      onProgress?.(items.length, total);
      cursor = page.next;
    }
    return items;
  }
}
