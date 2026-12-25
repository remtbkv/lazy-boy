import type { NextConfig } from "next";
import { watchPeers } from "./src/app/dev/wording/save/peer";

// Identity of THIS build, minted once when the config is evaluated (i.e. once per build,
// once per `next dev` process). The now-playing poll carries it back to the browser so a
// tab still running an old bundle notices and reloads itself — see docs/GOTCHAS.md
// "Deployment skew + stale tabs". On Vercel it's the commit sha; locally a timestamp, so
// two successive dev servers are distinguishable.
const BUILD_ID = process.env.VERCEL_GIT_COMMIT_SHA || `local-${Date.now().toString(36)}`;

// The wording editor (src/app/dev/wording) exists under `next dev` alone: its page and save route
// are page.dev.tsx and route.dev.ts, names a build does not read as routes, so no deployment has
// them. Its views are frames of this same origin, which the DENY below would block.
const DEV = process.env.NODE_ENV === "development";
// Its save route writes files, so it answers only a request whose socket is this computer's. Watched
// from here because Next loads this file before the server listens (instrumentation.ts loads during
// the first request, which would then be missed).
if (DEV) watchPeers();

const nextConfig: NextConfig = {
  ...(DEV ? { pageExtensions: ["tsx", "ts", "jsx", "js", "dev.tsx", "dev.ts"] } : {}),
  // `env` inlines at build time into BOTH bundles — the route handler and the client
  // comparator therefore compare the same literal.
  env: { NEXT_PUBLIC_BUILD_ID: BUILD_ID },
  // Client-side Router Cache. Every page here is `force-dynamic`, and Next's default for
  // dynamic routes is staleTimes 0 — i.e. re-fetch the whole RSC payload on EVERY navigation,
  // including going Back to a page you were just on. That's why revisits felt as slow as first
  // loads.
  //
  // 30s. Memory is not the constraint (the whole app is ~460KB of RSC text — home ~170KB,
  // playlists ~245KB, friends ~43KB); staleness is. A shorter hold means new plays surface on
  // a normal revisit rather than being masked by a cached payload. A hard reload always
  // bypasses this either way.
  experimental: {
    staleTimes: { dynamic: 30, static: 180 },
  },
  // The app's Spotify redirect URI is on 127.0.0.1, but `next dev` serves from
  // localhost — Next 16 treats that as cross-origin and blocks /_next dev
  // resources (HMR + client runtime), which silently breaks hydration so no
  // buttons work. Allow both hosts in dev.
  allowedDevOrigins: ["127.0.0.1", "localhost"],
  // libSQL/Turso client: the embedded `libsql` engine (used for the local file:
  // fallback in dev) is native — don't bundle it, load from node_modules.
  serverExternalPackages: ["@libsql/client", "libsql"],
  // `/` serves Home in place, with no 307 to /home first: a bare-domain open saves a round trip
  // (lane 71782's C7; pending Rem, 71782 For Rem 4). The address bar keeps `/`, so the chrome and
  // the metrics key read `/` as /home (lib/app-path.ts). beforeFiles, so it runs ahead of
  // app/page.tsx, which keeps every `/` this rule leaves alone: a browser waiting to be let in
  // (lane 72094) holds the request cookie (lib/request-cookie.ts REQUEST_COOKIE) or arrives with
  // ?from=spotify (lib/pending-request.ts SPOTIFY_REFUSED_HOME) or a form refusal's ?error=, and
  // gets its sign-up screen from that page as before. tests/lane71799-c7-root-home.test.ts holds
  // these three names to the code's.
  async rewrites() {
    return {
      beforeFiles: [
        {
          source: "/",
          missing: [
            { type: "cookie", key: "lb-request" },
            { type: "query", key: "from" },
            { type: "query", key: "error" },
          ],
          destination: "/home",
        },
      ],
      afterFiles: [],
      fallback: [],
    };
  },
  // Baseline security headers. (A strict CSP needs per-request nonces for Next's
  // inline runtime — left as a production follow-up; see docs/SECURITY.md.)
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=(), browsing-topics=()",
          },
          {
            key: "Strict-Transport-Security",
            value: "max-age=63072000; includeSubDomains; preload",
          },
        ],
      },
      ...(DEV ? [{ source: "/dev/wording/:path*", headers: [{ key: "X-Frame-Options", value: "SAMEORIGIN" }] }] : []),
    ];
  },
};

export default nextConfig;
