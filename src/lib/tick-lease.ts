// The tick worker's credential lease, `POST /api/cron/lease` (design c "with leased credentials",
// lane 71781 §4c, §6; lane 71797). The Zenbook's worker (ops/zenbook-tick) holds one secret,
// TICK_SECRET, and nothing durable besides: as its credentials near expiry it asks here for
//   - a store token: a 2-hour full-access group token, minted through Turso's platform API with the
//     TURSO_PLATFORM_TOKEN only Vercel holds (decision 24), with the telemetry store's token beside
//     it (the store on the Zenbook itself);
//   - the asked users' current Spotify access tokens, read through token-core's tokenForTick, so
//     refreshing, the dead-grant rules and TOKEN_KEYS stay on Vercel (CLAUDE.md rule 3). An access
//     token within 60 s of expiry is refreshed before it is returned (token-core isFresh). No
//     refresh token ever leaves: the reply carries uid, access token and expiry only.
// Per-user isolation: a user is served only when the claim's own rule leases them (`active`; only
// the admin under SIGNUPS=owner), and an entry is answered for the uid it was asked for and only
// when the token read names that uid. A token naming anyone else is refused, never returned.
// Every authorized call is logged before anything is handed out (app-db recordLeases: one `lease`
// row per user served, one `lease-store` row per store token); a log that cannot be written
// refuses the call. A refused secret writes nothing and costs one compare (cron-auth.ts
// leaseAuthorized, metered). Rotating TICK_SECRET on Vercel ends the worker's next lease; what it
// holds then expires on its own, within 2 hours (store) and 1 hour (Spotify).
import { isUidShape, type Uid } from "@/lib/identity";
import { RefreshError, type UserTokens } from "@/lib/token-core";
import { DecryptError } from "@/lib/token-crypto";
import { TokenKeyError } from "@/lib/token-keys";

/** How long a leased store token lives. */
export const STORE_LEASE_MS = 2 * 3_600_000;
/** The most users one lease may ask for. */
export const MAX_LEASE_UIDS = 32;

export type LeaseRefusalCode = "not-leasable" | "no-token" | "invalid-grant" | "decrypt" | "token-error" | "owner-mismatch";
export type LeasedToken = { uid: string; accessToken: string; expiresAt: number };
export type LeaseRefusal = { uid: string; code: LeaseRefusalCode };
export type LeaseReply = {
  ok: true;
  at: number;
  /** Vercel's SIGNUPS, the rule this lease applied: the worker's claim runs under it, never under the
   *  Zenbook's own environment (lane 71798, finding 1). */
  signups: "owner" | "invite";
  /** Vercel's FRIENDS_LINKING, for a worker built before lane 72716, which delivered held songs only
   *  when it was true. A worker built since reads the switch from its claim (app-db
   *  stampFriendsLinking) and ignores this field (docs/FRIENDS.md §10). */
  friendsLinking: boolean;
  tokens: LeasedToken[];
  refused: LeaseRefusal[];
  store?: { token: string; expiresAt: number; telemetryToken: string | null };
  storeError?: string;
};

export type LeaseDeps = {
  now: () => number;
  /** cron-auth.ts leaseAuthorized. */
  authorized: (authorization: string | null) => boolean;
  signups: () => "owner" | "invite";
  /** identity.ts friendsLinkingOn. */
  friendsLinking: () => boolean;
  /** app-db.ts leasableUids: the asked uids the claim's rule leases, minted from their rows. */
  leasable: (uids: string[], signups: "owner" | "invite") => Promise<Uid[]>;
  /** auth.ts tokenForTick: the stored token, refreshed when within 60 s of expiry. */
  tokenFor: (uid: Uid) => Promise<UserTokens | null>;
  /** turso-platform.ts mintGroupToken("2h"). */
  mintStoreToken: () => Promise<string>;
  telemetryToken: () => string | null;
  /** app-db.ts recordLeases. */
  record: (at: number, uids: string[], store: boolean) => Promise<void>;
};

type Answer = { status: number; body: Record<string, unknown> };

const refusalOf = (e: unknown): LeaseRefusalCode => {
  if (e instanceof RefreshError && e.terminal) return "invalid-grant";
  if (e instanceof DecryptError || e instanceof TokenKeyError) return "decrypt";
  return "token-error";
};

/** Parse the asked body: `{ store?: boolean, uids?: string[] }`, each uid well formed. */
function parse(body: unknown): { store: boolean; uids: string[] } | null {
  if (!body || typeof body !== "object") return null;
  const b = body as { store?: unknown; uids?: unknown };
  if (b.store !== undefined && typeof b.store !== "boolean") return null;
  const raw: unknown = b.uids ?? [];
  if (!Array.isArray(raw) || raw.length > MAX_LEASE_UIDS || !raw.every(isUidShape)) return null;
  return { store: b.store === true, uids: [...new Set(raw)] };
}

/** The lease. The body is read only once the secret has matched. */
export async function runLease(deps: LeaseDeps, authorization: string | null, readBody: () => Promise<unknown>): Promise<Answer> {
  if (!deps.authorized(authorization)) return { status: 401, body: { ok: false, error: "forbidden" } };
  const asked = parse(await readBody().catch(() => null));
  if (!asked) return { status: 400, body: { ok: false, error: "bad-request" } };
  const now = deps.now();
  const signups = deps.signups();
  let leasable: Uid[];
  try {
    leasable = await deps.leasable(asked.uids, signups);
  } catch {
    return { status: 503, body: { ok: false, error: "store" } };
  }
  const tokens: LeasedToken[] = [];
  const refused: LeaseRefusal[] = [];
  await Promise.all(
    asked.uids.map(async (asks) => {
      // The uid each entry names is the one its users row gave, equal to the one asked.
      const uid = leasable.find((u) => u === asks);
      if (!uid) return void refused.push({ uid: asks, code: "not-leasable" });
      let t: UserTokens | null;
      try {
        t = await deps.tokenFor(uid);
      } catch (e) {
        return void refused.push({ uid, code: refusalOf(e) });
      }
      if (!t) return void refused.push({ uid, code: "no-token" });
      if (t.uid !== uid) return void refused.push({ uid, code: "owner-mismatch" });
      tokens.push({ uid, accessToken: t.accessToken, expiresAt: t.expiresAt });
    }),
  );

  let store: LeaseReply["store"];
  let storeError: string | undefined;
  if (asked.store) {
    try {
      store = { token: await deps.mintStoreToken(), expiresAt: now + STORE_LEASE_MS, telemetryToken: deps.telemetryToken() };
    } catch {
      storeError = "mint-failed";
    }
  }

  try {
    await deps.record(now, tokens.map((t) => t.uid), !!store);
  } catch {
    return { status: 503, body: { ok: false, error: "log" } };
  }
  console.log(`[lease] tokens=${tokens.length} refused=${refused.length} store=${store ? 1 : 0}${storeError ? ` ${storeError}` : ""}`);
  const reply: LeaseReply = { ok: true, at: now, signups, friendsLinking: deps.friendsLinking(), tokens, refused, ...(store ? { store } : {}), ...(storeError ? { storeError } : {}) };
  return { status: 200, body: reply };
}
