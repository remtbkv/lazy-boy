// Lane 71766, finding 71723-3: a server-error row names no user, so /usage lists it for the admin,
// the backups keep it and a friend's deletion never finds it. Its message is filed with the ids
// that name a person masked: the requester's uid (from their session cookie, decoded only), any
// `lb-u-<uid>` database, and a 22-character Spotify id. /privacy: "Errors the server runs into are
// logged by page and message, with no account's ID."
import { encode } from "next-auth/jwt";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ rows: [] as { meta: string | null; page: string }[], uids: [] as unknown[] }));
vi.mock("@/lib/db", () => ({
  recordClientMetrics: async (rows: { meta: string | null; page: string }[], uid: unknown = null) => {
    state.rows.push(...rows);
    state.uids.push(uid);
  },
}));

const SECRET = "lane71766-AUTH_SECRET-0123456789abcdef0123";
const FRIEND = "fr2end7uidzq";
const OTHER = "ot4eruidabcd";
const PLAYLIST = "37i9dQZF1DXcBWIGoYBM5M";
const route = { routerKind: "App Router", routePath: "/(app)/playlists/[id]/page", routeType: "render", revalidateReason: undefined } as const;

async function cookieFor(uid: string, name: string, secret = SECRET): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return `${name}=${await encode({ token: { uid, ep: 0, auth_time: now }, secret, salt: name })}`;
}

async function record(message: string, cookie?: string): Promise<string> {
  const { onRequestError } = await import("@/instrumentation");
  const err = Object.assign(new Error(message), { digest: "d1" });
  await onRequestError(err, { path: `/playlists/${PLAYLIST}`, method: "GET", headers: cookie ? { cookie } : {} }, route);
  return String(state.rows.at(-1)?.meta);
}

beforeEach(() => {
  state.rows = [];
  state.uids = [];
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("AUTH_SECRET", SECRET);
});
afterEach(() => vi.unstubAllEnvs());

describe("finding 71723-3: a server-error row's message carries no id of a person", () => {
  it("masks the requester's uid, read from the production session cookie", async () => {
    const meta = await record(`no database is named for user ${FRIEND}: the identity read or the claim names it`,
      await cookieFor(FRIEND, "__Secure-authjs.session-token"));
    expect(meta).toBe("d1 no database is named for user <uid>: the identity read or the claim names it");
    expect(state.uids).toEqual([null]);
  });

  it("masks it under the plain cookie name too (http, as in local dev)", async () => {
    const meta = await record(`deletion ${FRIEND}: rows remain after the lease window`, await cookieFor(FRIEND, "authjs.session-token"));
    expect(meta).toBe("d1 deletion <uid>: rows remain after the lease window");
  });

  it("masks any user database's name, a restore's -r<N> included, with or without a session", async () => {
    expect(await record(`no URL for database lb-u-${OTHER}: STORE_URL_TEMPLATE is unset or has no {db}`)).toBe(
      "d1 no URL for database lb-u-<uid>: STORE_URL_TEMPLATE is unset or has no {db}",
    );
    expect(await record(`platform: GET lb-u-${OTHER}-r2 answered 500`)).toBe("d1 platform: GET lb-u-<uid> answered 500");
  });

  it("masks a Spotify id in a Spotify path", async () => {
    expect(await record(`non-JSON 502 body from GET /playlists/${PLAYLIST}/items?offset=0`)).toBe(
      // The query string goes too: error-scrub.ts runs after maskIds (lane 71755 F4, landed by lane 71758).
      "d1 non-JSON 502 body from GET /playlists/<id>/items?[id]",
    );
  });

  it("masks before the 200-character cut, so a split id is not filed in part", async () => {
    // "d1 " + 175 + " /playlists/" = 190 characters, so the cut at 200 keeps the id's first 10:
    // a mask after the cut would see 10 characters, not 22, and file them.
    const meta = await record(`${"x".repeat(175)} /playlists/${PLAYLIST}`);
    expect(meta).not.toContain(PLAYLIST.slice(0, 8));
    expect(meta.length).toBeLessThanOrEqual(200);
  });

  it("a cookie under another secret, a garbled one, or none names nobody, and the row is still filed", async () => {
    const msg = `boom for ${FRIEND}`;
    // No uid is read, but error-scrub.ts (lane 71755 F4) still hides any bare uid shape.
    const filed = "d1 boom for [id]";
    expect(await record(msg, await cookieFor(FRIEND, "__Secure-authjs.session-token", "another-secret-0123456789abcdef0123"))).toBe(filed);
    expect(await record(msg, "__Secure-authjs.session-token=not-a-jwe")).toBe(filed);
    expect(await record(msg)).toBe(filed);
    expect(state.rows.map((r) => r.page)).toEqual(Array(3).fill("/(app)/playlists/[id]/page"));
  });

  it("leaves a message with no id as it was", async () => {
    expect(await record("Spotify is rate-limiting — try again shortly.", await cookieFor(FRIEND, "__Secure-authjs.session-token"))).toBe(
      "d1 Spotify is rate-limiting — try again shortly.",
    );
  });
});
