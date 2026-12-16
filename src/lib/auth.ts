// Auth.js v5 config — the single place Spotify tokens are minted and refreshed.
// Fixes the prototype's scattered `_ensure_token()` pattern.

import NextAuth, { customFetch } from "next-auth";
import Spotify from "next-auth/providers/spotify";
import { cache } from "react";
import {
  checkIdentity,
  mintUid,
  ownerOnlyLookup,
  ownerUid,
  signupsMode,
  type IdentityVerdict,
  type Uid,
} from "@/lib/identity";
import { isOwnerSignIn } from "@/lib/owner";
import { gateJwt, sessionFields, signInClaims } from "@/lib/session-gate";
import type { OwnedToken } from "@/lib/spotify";
import { SPOTIFY_NOT_REGISTERED, spotifyUserinfo } from "@/lib/spotify/userinfo";
import { createTokenCore, isFresh, RefreshError, type UserTokens } from "@/lib/token-core";
import { ownerTokenStore } from "@/lib/token-store-owner";

// Spotify banned `localhost` redirect URIs (Nov 2025): only the loopback IP literal
// `http://127.0.0.1:PORT` is allowed over HTTP. But Next.js normalizes 127.0.0.1 ->
// localhost in request URLs, so Auth.js would otherwise send a `localhost` redirect_uri
// that Spotify rejects. We pin the callback to the loopback IP in both OAuth steps:
//   1. the authorize request (authorization.params.redirect_uri), and
//   2. the token exchange (provider customFetch, below).
// The matching `localhost -> 127.0.0.1` rewrite for the post-login redirect lives in
// src/app/api/auth/[...nextauth]/route.ts. Access the app at http://127.0.0.1:3000.
const ORIGIN = (process.env.AUTH_URL ?? "http://127.0.0.1:3000")
  .replace(/\/$/, "")
  .replace("localhost", "127.0.0.1");
const CALLBACK_URL = `${ORIGIN}/api/auth/callback/spotify`;

// Scopes ported from PlaylistManager.py (read/modify library, playlists, playback).
const SCOPES = [
  "user-read-private",
  "user-read-email",
  "user-library-read",
  "user-library-modify",
  "playlist-read-private",
  "playlist-read-collaborative",
  "playlist-modify-private",
  "playlist-modify-public",
  "user-read-playback-state",
  "user-read-currently-playing",
  "user-modify-playback-state",
  "user-read-recently-played",
  "user-read-playback-position",
].join(" ");

// Custom fields we stash on the JWT (kept local so the callbacks don't depend on
// module-augmentation resolution).
type SpotifyToken = {
  uid?: string;
  ep?: number;
  auth_time?: number;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  error?: "RefreshAccessTokenError";
};

// The token core, per user (src/lib/token-core.ts: the refresh, the in-flight map and the lock,
// all keyed by uid). Phase 1 has one user: its store is the owner's plaintext `meta` row.
const core = createTokenCore(ownerTokenStore(ownerUid));

// ── Request-scoped reads ───────────────────────────────────────────────────────────────
// One tokens read per request instead of one per callback. /home calls auth() twice (the
// (app) layout and home/page), and each call read the tokens row in BOTH the jwt and the
// session callback — 4 serial primary round trips (~20-30ms median each, tails to 700ms)
// before any content. React cache() scopes this box to the request, so they share one read.
// The box holds the PROMISE, and every write/refresh republishes it, so a later read in the
// same request sees the fresh tokens instead of the pre-refresh snapshot. It is keyed by uid,
// so two users can never share a box even where cache() is a pass-through.
// Outside a request (the cron path) cache() has no dispatcher and is a pass-through: each
// call gets a fresh box, i.e. a plain direct read. Anything that polls or double-checks the
// DB across instances (the token core's refresh paths, getValidAccessToken) deliberately
// reads DIRECTLY — those need real-time state, not this request's snapshot.
const tokenBox = cache((_uid: Uid) => ({ p: null as Promise<UserTokens | null> | null }));
function readTokensShared(uid: Uid): Promise<UserTokens | null> {
  const box = tokenBox(uid);
  box.p ??= core.getStored(uid);
  return box.p;
}
/** Publish what the DB now holds (null after a clear), or the cookie's grant when its migration
 *  write failed, so later reads in this request don't serve a stale — or dead — token. */
function publishTokens(uid: Uid, t: UserTokens | null): void {
  tokenBox(uid).p = Promise.resolve(t);
}

// The identity check (docs/multi-user/PLAN.md §5.1), once per request per cookie: the jwt
// callback and the session callback ask the same box. Phase 1's lookup is the OWNER_UID
// constant (no app database yet), so it never throws; Phase 2's app-database read can, and
// that is the "unavailable" outcome.
const identityFor = cache(
  (uid: unknown, ep: unknown, authTime: unknown): Promise<IdentityVerdict> =>
    checkIdentity({ uid, ep, auth_time: authTime }, ownerOnlyLookup(ownerUid()), {
      now: Date.now(),
      signups: signupsMode(),
    }),
);

/** The Spotify access token for THIS request — server-only, and deliberately NOT a field on
 *  the session.
 *
 *  It used to be `session.accessToken`, which Auth.js serializes straight to the browser at
 *  `GET /api/auth/session`: any authenticated request there — so any script running on the
 *  origin — got back a live token carrying all 13 scopes, including the modify ones. Nothing
 *  client-side ever read it (this app mounts no SessionProvider), so it now travels through
 *  the request-scoped token box instead of through the session object.
 *
 *  CALL IT AFTER auth() IN THE SAME REQUEST. The jwt callback is what refreshes an expired
 *  token and publishes the result into the box; on its own this returns whatever is stored,
 *  fresh or not. That ordering is the reason this is a bare accessor and not another refresh
 *  path — refresh stays centralized in the jwt callback and getValidAccessToken (rule 3).
 *
 *  Free: it reads the box the jwt callback already populated — the same read the session
 *  callback used to make to fill the field in. */
export async function spotifyAccessTokenFor(uid: Uid): Promise<OwnedToken | undefined> {
  return readSpotifyAccessToken(uid).catch(() => undefined);
}

/** spotifyAccessTokenFor without the swallow: undefined only when the user has no token row,
 *  and a failed read rejects. getSpotify needs the difference, because it answers undefined
 *  with a redirect to /login, which a store blip must never send (8024-5, lane 8074). */
export async function readSpotifyAccessToken(uid: Uid): Promise<OwnedToken | undefined> {
  const t = await readTokensShared(uid);
  return t ? { uid: t.uid, accessToken: t.accessToken } : undefined;
}

// Server-side, session-less access token for background jobs (e.g. the cron sync) that run
// without a request. Reuses the same stored tokens and shared refresh lock as the request
// path, so background and request refreshes coordinate (no PKCE rotation races). Returns
// null when the user has no row or the refresh is dead; rejects when it cannot tell (a
// transient refresh failure or a failed store read), so null always means "sign in again".
export async function getValidAccessTokenFor(uid: Uid): Promise<OwnedToken | null> {
  const t = await core.getValidAccessToken(uid);
  return t ? { uid: t.uid, accessToken: t.accessToken } : null;
}

export const { handlers, signIn, signOut, auth } = NextAuth({
  // We serve on the loopback IP (127.0.0.1) and wrap the route handler, a non-standard
  // host setup. Trust it explicitly so Auth.js never refuses the host with a generic
  // "server configuration" error.
  trustHost: true,
  // Persistent JWT session: the session cookie carries a 30-day expiry so you
  // stay signed in across browser restarts. The Spotify access token inside it
  // is short-lived (~1h) but is silently refreshed in the jwt callback below, so
  // the long-lived session never forces a re-login as long as the refresh works.
  session: {
    strategy: "jwt",
    maxAge: 30 * 24 * 60 * 60, // 30 days
  },
  // A failed sign-in lands on /login with ?error=<code>, which the page explains, never on
  // Auth.js's generic error page.
  pages: { error: "/login" },
  providers: [
    Spotify({
      clientId: process.env.SPOTIFY_CLIENT_ID,
      clientSecret: process.env.SPOTIFY_CLIENT_SECRET,
      // Include the full url: passing only `params` would drop the provider's
      // default authorization endpoint and break URL construction. The explicit
      // redirect_uri forces the loopback IP in the authorize step.
      authorization: {
        url: "https://accounts.spotify.com/authorize",
        // show_dialog forces Spotify's consent screen on every login. Without it, Spotify
        // silently reuses a user's PRIOR consent — so any scope added after they first
        // authorized (or granted by an earlier app sharing this client id) is never issued,
        // and the token keeps the old, smaller scope set. That's what made playback control
        // (`user-modify-playback-state`) 403 "Forbidden" while reads kept working. Forcing
        // the dialog makes a fresh login grant the current full SCOPES.
        params: { scope: SCOPES, redirect_uri: CALLBACK_URL, show_dialog: "true" },
      },
      // Read /v1/me ourselves: an account outside the dev-mode allowlist gets a plain-text 403
      // that Auth.js's JSON parse turned into a "server configuration" error. See userinfo.ts.
      userinfo: { url: "https://api.spotify.com/v1/me", request: spotifyUserinfo },
      // Force the same loopback redirect_uri in the token exchange (Auth.js would
      // otherwise send the normalized `localhost` one, which Spotify rejects).
      [customFetch]: async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.startsWith("https://accounts.spotify.com/api/token") && init?.body) {
          const body = init.body;
          if (body instanceof URLSearchParams && body.has("redirect_uri")) {
            body.set("redirect_uri", CALLBACK_URL);
          }
        }
        return fetch(input, init);
      },
    }),
  ],
  callbacks: {
    // Owner-only. Runs before jwt, so a refused account never reaches the token write below;
    // Auth.js answers it with AccessDenied. See lib/owner.ts. With no OWNER_UID configured
    // there is no uid to put on the cookie, so every sign-in is refused (multi-user Phase 1).
    async signIn({ profile }) {
      if (profile?.id === SPOTIFY_NOT_REGISTERED) return "/login?error=SpotifyNotRegistered";
      if (!ownerUid()) {
        console.error("[auth] OWNER_UID is unset or malformed: refusing sign-in");
        return false;
      }
      return isOwnerSignIn(profile?.id ?? undefined);
    },
    async jwt({ token, account }) {
      const t = token as SpotifyToken;
      // Initial sign-in: name the user on the cookie (uid, session epoch, auth_time, from the
      // owner constant in Phase 1, never from the incoming cookie), then stash tokens in the
      // DB (the source of truth) and keep the cookie lean. The DB lets concurrent refreshes
      // coordinate (see the token core's refreshShared).
      if (account) {
        const claims = signInClaims(ownerUid(), Date.now());
        if (!claims) return null;
        t.uid = claims.uid;
        t.ep = claims.ep;
        t.auth_time = claims.auth_time;
        const uid = mintUid(claims.uid);
        const tokens: UserTokens = {
          uid,
          accessToken: account.access_token!,
          refreshToken: account.refresh_token!,
          expiresAt: account.expires_at!,
        };
        try {
          await core.setTokens(uid, tokens);
          // The session callback reads next, in this same request — hand it what we wrote
          // instead of making it re-read the row we just stamped.
          publishTokens(uid, tokens);
          // Stored in the DB (the source of truth) — keep the cookie lean.
          delete t.accessToken;
          delete t.refreshToken;
          delete t.expiresAt;
        } catch {
          // DB write failed (e.g. a transient Turso hiccup). Don't fail the whole
          // login with a server error — keep the tokens in the JWT cookie instead; the
          // migration path below moves them to the DB on a later request once it's back.
          t.accessToken = tokens.accessToken;
          t.refreshToken = tokens.refreshToken;
          t.expiresAt = tokens.expiresAt;
        }
        delete t.error;
        return t;
      }

      // Every later request: who is this? Refused (no uid — every cookie minted before Phase 1
      // — an unknown uid, a stale epoch, a sign-in over 30 days old) signs the request out.
      // Unavailable keeps the cookie exactly as it is and sets no uid, so nothing below runs
      // and requireUser() answers a retryable error.
      const verdict = await identityFor(t.uid, t.ep, t.auth_time);
      if (!gateJwt(t, verdict)) return null;
      if (verdict.kind !== "allowed") return t;
      const uid = verdict.uid;

      let stored: UserTokens | null;
      try {
        stored = await readTokensShared(uid);
      } catch {
        // Transient DB read error — a Turso hiccup must NOT crash the request into a
        // Configuration error / forced logout. Keep the session exactly as-is and let a
        // later request resolve the token.
        return t;
      }
      // Move tokens the cookie still carries into the DB: older sessions that kept them there,
      // and a sign-in whose token write failed (above), which usually finds the previous
      // grant's row still stored (70119-2). Only a grant newer than the row moves. auth() never
      // rewrites the cookie (the no-argument form drops its Set-Cookie), so these tokens come
      // back on every request, and once a refresh has rotated the row they are stale.
      if (
        t.refreshToken &&
        t.accessToken &&
        t.expiresAt &&
        (!stored || t.expiresAt > stored.expiresAt)
      ) {
        const readRt = stored?.refreshToken;
        stored = {
          uid,
          accessToken: t.accessToken,
          refreshToken: t.refreshToken,
          expiresAt: t.expiresAt,
        };
        // Best-effort: if the write fails, keep the cookie tokens and retry next time.
        try {
          // The newer-than check was made on the row read above, so with a row the write is the
          // refresh's compare-and-set on that row's refresh token: a grant that landed since (another
          // request's migration and refresh, a sign-in) or a logout's delete wins (70165-1). With no
          // row it is insert-if-absent, so a grant another request wrote since wins too (70190-1). Then
          // carry on with what the store holds, which is the cookie's grant only if the write landed.
          await core.setRefreshedTokens(uid, stored, readRt ?? null);
          stored = await core.getStored(uid);
          publishTokens(uid, stored);
          delete t.accessToken;
          delete t.refreshToken;
          delete t.expiresAt;
        } catch {
          // Keep the cookie tokens; a later request migrates them. This request runs on them: the
          // gate below allows them, so publish them for getSpotify's read too (70646-1).
          publishTokens(uid, stored);
        }
      }
      if (!stored) {
        t.error = "RefreshAccessTokenError";
        return t;
      }
      // Still valid (>60s headroom)?
      if (isFresh(stored)) {
        delete t.error;
        return t;
      }
      // Expired: refresh through the shared lock, always using the latest token.
      try {
        // refreshShared resolves to the tokens now in the DB (ours, or a winner's) — publish
        // them so the session callback hands out the fresh access token rather than the
        // expired one this request started with.
        publishTokens(uid, await core.refreshShared(uid, stored.refreshToken));
        delete t.error;
      } catch (e) {
        if (e instanceof RefreshError && e.terminal) {
          // Refresh token is genuinely dead → real re-login required, unless another
          // process already rotated to a fresh one (then this failure is a stale race).
          // Guarded so a DB error while checking doesn't itself crash the callback.
          try {
            // Against the token the failed call sent, which a joined refresh may not have
            // read from this request's row (70967-2).
            await core.clearTokensIfStale(uid, e.attemptedRefreshToken ?? stored.refreshToken);
            // DIRECT read: it has to see the post-clear state, which the request box can't
            // (it still holds the token we just failed with). Publishing the result is what
            // keeps the session callback from handing out that dead token.
            const after = await core.getStored(uid);
            publishTokens(uid, after);
            if (after) delete t.error;
            else t.error = "RefreshAccessTokenError";
          } catch {
            /* DB unreachable — keep the session and retry next request */
          }
        }
        // Transient failure: keep the session; the next request retries.
      }
      return t;
    },
    async session({ session, token }) {
      const t = token as SpotifyToken;
      // Whatever this callback puts on `session` is what Auth.js hands the browser at
      // GET /api/auth/session. So: the refresh state and who the request runs as (the uid,
      // not a credential), and nothing else. The Spotify access token used to be set here —
      // server code now takes it from spotifyAccessTokenFor() instead, which reads the same
      // request-scoped box this callback used to read.
      Object.assign(session, sessionFields(await identityFor(t.uid, t.ep, t.auth_time)));
      session.error = t.error;
      return session;
    },
  },
});
