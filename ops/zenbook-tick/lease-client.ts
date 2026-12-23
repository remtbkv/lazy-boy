// The worker's side of the credential lease (src/lib/tick-lease.ts, /api/cron/lease; lane 71797).
// Everything it holds lives in this object's fields and nowhere else: no file, no log line, no
// environment variable. It holds TICK_SECRET (handed in at start, then removed from process.env
// by worker.ts), the 2-hour store token and the telemetry token, and each user's current access
// token with its expiry. It never holds a refresh token: Vercel refreshes (token-core.ts).
import type { Uid } from "@/lib/identity";
import { RefreshError, type UserTokens } from "@/lib/token-core";
import { DecryptError } from "@/lib/token-crypto";
import type { LeaseReply } from "@/lib/tick-lease";

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type LeaseClientOptions = {
  url: string;
  secret: string;
  fetch?: FetchLike;
  now?: () => number;
  /** Lease a new store token when the held one has less than this left (default 15 minutes). */
  storeMarginMs?: number;
  /** A lease call's own timeout (default 15 s). */
  timeoutMs?: number;
};

/** A lease that could not be had (Vercel unreachable, a refused secret, a 5xx, a bad body): the
 *  worker's own failure, which worker.ts reads as "do not claim" and handoff.ts's worker queue as
 *  "release unmoved". */
export class LeaseError extends Error {
  constructor(readonly status: number | null, message: string) {
    super(message);
    this.name = "LeaseError";
  }
}

type Held = { accessToken: string; expiresAt: number };
type Waiter = { resolve: (t: UserTokens | null) => void; reject: (e: unknown) => void };

/** An access token is used until 60 s before its expiry, as tick.ts boundToken uses it. */
const ACCESS_MARGIN_S = 60;

export class LeaseClient {
  private readonly url: string;
  private readonly secret: string;
  private readonly doFetch: FetchLike;
  private readonly now: () => number;
  private readonly storeMarginMs: number;
  private readonly timeoutMs: number;
  private store: { token: string; expiresAt: number; telemetryToken: string | null } | null = null;
  private readonly tokens = new Map<Uid, Held>();
  private waiting = new Map<Uid, Waiter[]>();
  private batch: ReturnType<typeof setTimeout> | null = null;

  /** Vercel's clock minus ours at the last lease that answered (its Date header), in ms. */
  skewMs: number | null = null;
  /** When the last lease call answered 200, and when the last one failed (epoch ms; 0: never). */
  lastOkAt = 0;
  lastFailAt = 0;
  /** The status of the last failure (null: no answer at all). 401 means the secret was refused. */
  lastFailStatus: number | null = null;
  /** Vercel's SIGNUPS as the last lease that answered named it; null when it named none (an older
   *  deployment). The worker's claim runs under it (lane 71798, finding 1). */
  signups: "owner" | "invite" | null = null;
  /** Vercel's FRIENDS_LINKING as the last lease that answered named it; false when it named none.
   *  The worker's ticks deliver held songs only when true (docs/FRIENDS.md §10). */
  friendsLinking = false;

  constructor(o: LeaseClientOptions) {
    this.url = o.url;
    this.secret = o.secret;
    this.doFetch = o.fetch ?? ((input, init) => fetch(input, init));
    this.now = o.now ?? Date.now;
    this.storeMarginMs = o.storeMarginMs ?? 15 * 60_000;
    this.timeoutMs = o.timeoutMs ?? 15_000;
  }

  /** The store token while it has not expired; null otherwise. */
  storeToken(): string | null {
    return this.store && this.now() < this.store.expiresAt ? this.store.token : null;
  }

  telemetryToken(): string | null {
    return this.store && this.now() < this.store.expiresAt ? this.store.telemetryToken : null;
  }

  /** Lease a store token unless the held one has storeMarginMs left. Throws LeaseError. */
  async ensureStore(): Promise<void> {
    if (this.store && this.store.expiresAt - this.now() > this.storeMarginMs) return;
    const r = await this.call({ store: true, uids: [] });
    if (!r.store) throw new LeaseError(200, `lease: no store token (${r.storeError ?? "absent"})`);
    this.store = r.store;
  }

  /** The users whose held token is used up within `withinMs`: worker.ts leases them before a tick. */
  expiringWithin(withinMs: number): Uid[] {
    const limit = (this.now() + withinMs) / 1000 + ACCESS_MARGIN_S;
    return [...this.tokens].filter(([, t]) => t.expiresAt < limit).map(([uid]) => uid);
  }

  /** Lease these users' tokens now, in one call. Throws LeaseError. */
  async refresh(uids: Uid[]): Promise<void> {
    if (uids.length === 0) return;
    const r = await this.call({ uids });
    this.take(r, uids);
  }

  /** tick.ts's `tokenFor`: the held token while it has over a minute left, else a lease. The calls
   *  made in one turn of the event loop (a tick's steps start together) share one lease. Null when
   *  the user has no token row (the step's no-token); a dead grant throws the terminal
   *  RefreshError and a blob Vercel cannot decrypt a DecryptError, so the step codes them as on
   *  Vercel; anything else throws, a LeaseError when the lease itself failed. */
  tokenFor(uid: Uid): Promise<UserTokens | null> {
    const held = this.tokens.get(uid);
    if (held && this.now() / 1000 < held.expiresAt - ACCESS_MARGIN_S) return Promise.resolve(this.owned(uid, held));
    return new Promise((resolve, reject) => {
      const list = this.waiting.get(uid) ?? [];
      list.push({ resolve, reject });
      this.waiting.set(uid, list);
      this.batch ??= setTimeout(() => void this.flush(), 0);
    });
  }

  /** Drop one user's held access token: their token row is gone (Log out, Disconnect), so the
   *  worker neither uses nor renews it (deps.ts, lane 71727 row 4). */
  drop(uid: Uid): void {
    this.tokens.delete(uid);
  }

  /** Drop everything held (worker.ts calls it when the secret is refused). */
  forget(): void {
    this.store = null;
    this.tokens.clear();
  }

  private owned(uid: Uid, t: Held): UserTokens {
    // No refresh token on the Zenbook: the field is empty, and nothing on the tick's path reads it.
    return { uid, accessToken: t.accessToken, refreshToken: "", expiresAt: t.expiresAt };
  }

  private async flush(): Promise<void> {
    this.batch = null;
    const asked = this.waiting;
    this.waiting = new Map();
    const uids = [...asked.keys()];
    let r: LeaseReply;
    try {
      r = await this.call({ uids });
    } catch (e) {
      for (const ws of asked.values()) for (const w of ws) w.reject(e);
      return;
    }
    this.take(r, uids);
    for (const [uid, ws] of asked) {
      let settle: (w: Waiter) => void;
      const held = this.tokens.get(uid);
      const refusal = r.refused.find((x) => x.uid === uid);
      if (held && r.tokens.some((t) => t.uid === uid)) settle = (w) => w.resolve(this.owned(uid, held));
      else if (refusal?.code === "no-token") settle = (w) => w.resolve(null);
      else if (refusal?.code === "invalid-grant") settle = (w) => w.reject(new RefreshError(true, "invalid_grant (lease)"));
      else if (refusal?.code === "decrypt") settle = (w) => w.reject(new DecryptError("lease"));
      else settle = (w) => w.reject(new Error(`lease: ${refusal?.code ?? "no answer"} for this user`));
      for (const w of ws) settle(w);
    }
  }

  /** Keep each returned token under the uid it was asked for, only when the entry names that uid. */
  private take(r: LeaseReply, asked: Uid[]): void {
    for (const t of r.tokens) {
      const uid = asked.find((a) => a === t.uid);
      if (!uid || typeof t.accessToken !== "string" || typeof t.expiresAt !== "number") continue;
      this.tokens.set(uid, { accessToken: t.accessToken, expiresAt: t.expiresAt });
    }
    for (const x of r.refused) {
      const uid = asked.find((a) => a === x.uid);
      if (uid) this.tokens.delete(uid);
    }
  }

  private async call(body: { store?: boolean; uids: string[] }): Promise<LeaseReply> {
    const sent = this.now();
    let res: Response;
    try {
      res = await this.doFetch(this.url, {
        method: "POST",
        headers: { authorization: `Bearer ${this.secret}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        cache: "no-store",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      this.fail(null);
      throw new LeaseError(null, `lease: no answer (${e instanceof Error ? e.name : "error"})`);
    }
    const date = Date.parse(res.headers.get("date") ?? "");
    if (Number.isFinite(date)) this.skewMs = date - (sent + (this.now() - sent) / 2);
    if (res.status !== 200) {
      this.fail(res.status);
      if (res.status === 401) this.forget();
      throw new LeaseError(res.status, `lease: answered ${res.status}`);
    }
    const json = (await res.json().catch(() => null)) as LeaseReply | null;
    if (!json || json.ok !== true || !Array.isArray(json.tokens) || !Array.isArray(json.refused)) {
      this.fail(200);
      throw new LeaseError(200, "lease: bad body");
    }
    this.lastOkAt = this.now();
    this.signups = json.signups === "owner" || json.signups === "invite" ? json.signups : null;
    this.friendsLinking = json.friendsLinking === true;
    return json;
  }

  private fail(status: number | null): void {
    this.lastFailAt = this.now();
    this.lastFailStatus = status;
  }
}
