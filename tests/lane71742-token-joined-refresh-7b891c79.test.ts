// Port of main 7b891c79 (lane 71007, finding 70967-2) to the production line: a terminal
// RefreshError carries the refresh token the call sent, and the dead-grant check runs against it.
// A caller that joined another request's in-flight refresh read a different row than the one that
// refresh sent, so checking against its own read could clear (or, with stop and keep, mark dead)
// a grant that never reached Spotify. Main's hand case (tests/lane71007-token-clear.test.ts), on
// the harness's memory store with production's rev-based writes; the write that puts an untried,
// expired grant on the row while rt0's refresh is out stands in for main's cookie migration,
// which this line does not have. Main's seeded sim models main's TokenStore and is not carried.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTokenCore } from "@/lib/token-core";
import { A, EXPIRED, memoryTokenStore } from "./isolation/harness";

beforeEach(() => {
  process.env.SPOTIFY_CLIENT_ID = "cid";
  process.env.SPOTIFY_CLIENT_SECRET = "csecret";
});
afterEach(() => vi.unstubAllGlobals());

const tick = () => new Promise<void>((r) => setImmediate(r));

function heldInvalidGrant() {
  let release!: () => void;
  const answered = new Promise<void>((r) => (release = r));
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const rt = new URLSearchParams(String(init?.body ?? "")).get("refresh_token") ?? "";
    calls.push(rt);
    await answered;
    // Lane 72722 (Q18 A): the untried grant now gets its own renewal, which works.
    if (rt !== "rt0") return Response.json({ access_token: "at-renewed", expires_in: 3600 });
    return Response.json({ error: "invalid_grant" }, { status: 400 });
  });
  return { calls, release };
}

async function joinedRefresh(core: ReturnType<typeof createTokenCore>, mem: ReturnType<typeof memoryTokenStore>, h: ReturnType<typeof heldInvalidGrant>) {
  const first = core.getValidAccessToken(A).catch((e: unknown) => e);
  for (let i = 0; i < 50 && h.calls.length === 0; i++) await tick();
  // While rt0's refresh is out, the row moves to an untried grant whose access token has expired.
  await mem.store.set(A, { accessToken: "at1", refreshToken: "rt1", expiresAt: EXPIRED + 500 });
  // The next request reads that row, finds it expired, and joins rt0's refresh in flight.
  const second = core.getValidAccessToken(A).catch((e: unknown) => e);
  for (let i = 0; i < 20; i++) await tick();
  h.release();
  return Promise.all([first, second]);
}

describe("70967-2: a caller that joins another's in-flight refresh checks the token that was sent", () => {
  it("clear mode: the untried grant's row is kept", async () => {
    const h = heldInvalidGrant();
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rt0", expiresAt: EXPIRED } });
    const core = createTokenCore(mem.store);
    const [g1, g2] = await joinedRefresh(core, mem, h);
    console.log(`[70967-2 clear] calls=${JSON.stringify(h.calls)} first=${JSON.stringify(g1)} second=${JSON.stringify(g2)} row=${JSON.stringify(mem.rows.get(A) ?? null)}`);
    // rt1 is never judged by rt0's failure; since lane 72722 (Rem's call Q18 A) it gets one
    // renewal of its own, which here works.
    expect(h.calls).toEqual(["rt0", "rt1"]);
    expect(mem.rows.get(A)?.refreshToken).toBe("rt1");
    expect(mem.rows.get(A)?.accessToken).toBe("at-renewed");
  });

  it("stop and keep (production's core): the untried grant is not marked dead", async () => {
    const h = heldInvalidGrant();
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rt0", expiresAt: EXPIRED } });
    const dead: string[] = [];
    const core = createTokenCore(mem.store, { onDeadGrant: async (uid) => void dead.push(uid) });
    await joinedRefresh(core, mem, h);
    console.log(`[70967-2 keep] calls=${JSON.stringify(h.calls)} dead=${JSON.stringify(dead)}`);
    expect(h.calls).toEqual(["rt0", "rt1"]); // rt1's own renewal (lane 72722, Q18 A)
    expect(dead).toEqual([]);
    expect(mem.rows.get(A)?.refreshToken).toBe("rt1");
  });

  it("control: a dead grant that was sent is still marked dead", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ error: "invalid_grant" }, { status: 400 }));
    const mem = memoryTokenStore({ [A]: { accessToken: "old", refreshToken: "rt0", expiresAt: EXPIRED } });
    const dead: string[] = [];
    const core = createTokenCore(mem.store, { onDeadGrant: async (uid) => void dead.push(uid) });
    expect(await core.getValidAccessToken(A)).toBeNull();
    expect(dead).toEqual([A]);
  });
});
