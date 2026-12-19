// Lane 71791, lane 71786's finding F3: every route and server action paid 3 to 4 serial app-database
// statements at the gate. auth.ts's two React cache() boxes memoize only inside a render; in a route
// handler or a server action each call builds a new box, so the session callback read the identity
// row again after the jwt callback had, and spotifyAccessTokenFor read the token row again after the
// jwt callback had. auth.ts's comment promised "one tokens read per request".
//
// Through the real Auth.js (the authz harness): the readers of the two rows are counted, the rest of
// app-db.ts runs as it is. After the fix the session callback takes the jwt callback's identity read
// (Auth.js hands it the object the jwt callback returned), and the jwt callback checks freshness on
// the expires_at the identity statement already read, so a route pays one identity read and, when it
// needs the Spotify token, one token read.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const reads = vi.hoisted(() => ({ identity: 0, token: 0 }));

vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));
vi.mock("@/lib/app-db", async (orig) => {
  const real = (await orig()) as typeof import("@/lib/app-db");
  return {
    ...real,
    readIdentityRow: async (uid: string) => {
      reads.identity++;
      return real.readIdentityRow(uid);
    },
    readTokenRow: async (uid: string) => {
      reads.token++;
      return real.readTokenRow(uid);
    },
  };
});

import { become, installSpotify, run, seedRem, spotifyCalls } from "./authz-harness";

// The seed and the first cold import of the routes took over 10 s on a loaded Mac (Dec 19).
vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

beforeAll(() => installSpotify());

async function counted(fn: () => Promise<unknown>) {
  reads.identity = 0;
  reads.token = 0;
  const out = await run(fn);
  return { out, identity: reads.identity, token: reads.token };
}

describe("the gate's app-database reads per route or action (lane 71786 F3)", () => {
  beforeEach(async () => {
    await seedRem();
    await become("rem");
  });

  it("GET /api/now-playing: one identity read and one token read", async () => {
    const { GET } = await import("@/app/api/now-playing/route");
    const r = await counted(() => GET());
    expect(r.out.kind).toBe("response");
    expect(JSON.parse((r.out as { text: string }).text).playing).not.toBeNull();
    console.log(`[F3] now-playing: identity reads ${r.identity}, token reads ${r.token}`);
    expect(r.identity).toBe(1);
    expect(r.token).toBe(1);
  });

  it("dockDataAction (no Spotify call): one identity read and no token read", async () => {
    const { dockDataAction } = await import("@/app/(app)/history-actions");
    const r = await counted(() => dockDataAction());
    expect(r.out.kind).toBe("value");
    expect((r.out as { value: { playlists: unknown[] } }).value.playlists.length).toBeGreaterThan(0);
    console.log(`[F3] dockDataAction: identity reads ${r.identity}, token reads ${r.token}`);
    expect(r.identity).toBe(1);
    expect(r.token).toBe(0);
  });

  it("control: an expired token is still refreshed at the gate, and the route uses the fresh one", async () => {
    await seedRem({ tokenExpiresAt: Math.floor(Date.now() / 1000) - 10 });
    await become("rem");
    const before = spotifyCalls.length;
    const { GET } = await import("@/app/api/now-playing/route");
    // ?fresh=1: past the route's 5 s memo, which the first case filled for Rem.
    const r = await counted(() => GET(new Request("http://127.0.0.1:3000/api/now-playing?fresh=1")));
    const calls = spotifyCalls.slice(before);
    expect(calls.some((c) => c.url.startsWith("https://accounts.spotify.com/api/token") && c.refreshToken === "rt-REM")).toBe(true);
    expect(calls.some((c) => c.url.includes("/me/player") && c.bearer === "at-REM-refreshed")).toBe(true);
    expect(JSON.parse((r.out as { text: string }).text).playing).not.toBeNull();
  });

  it("control: a session with no token row is still a dead grant (refused, /reconnect's case)", async () => {
    const { createClient } = await import("@libsql/client");
    const { appDatabaseUrl } = await import("@/lib/app-db");
    const c = createClient({ url: appDatabaseUrl(), intMode: "number" });
    await c.execute({ sql: "DELETE FROM user_tokens WHERE uid = ?", args: [process.env.OWNER_UID as string] });
    c.close();
    const { requireUser } = await import("@/lib/require-user");
    const g = await requireUser();
    expect(g).toMatchObject({ kind: "refused", deadGrant: true });
  });
});
