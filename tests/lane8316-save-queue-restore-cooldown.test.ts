// Lane 8316, finding 7909-2 (lane 7909's service known-answer audit; its 7909-2 case copied here).
// Save queue mutes the device, walks the queue on the fast client, and puts the volume back in the
// walk's finally. A 429 with Retry-After 30 on a skip sets client.ts's shared cooldown to ~30 s; the
// fast client throws while that cooldown is over 5 s, the walk's catch keeps the songs collected, and
// the volume restore, on the same fast client, threw and was swallowed: the device stayed at volume 0.
// The fix sends the restore on the patient client (lane 8309's, which already carries the playlist
// write after the walk), so it waits out the cooldown. The walk itself stays fast.
//
// Real spotifyClient / saveQueueAction -> Service -> Resources -> HttpClient against a scripted Spotify
// behind a stubbed global fetch; the store side is tests/setup.ts's throwaway SQLite file. Each test
// re-imports the modules (vi.resetModules), so client.ts's module-scoped cooldown does not leak.
// Nothing reaches Spotify.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tok = vi.hoisted(() => ({ access: "t-old", expiresAt: 0, rotations: 0 }));

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({
  unstable_rethrow: () => {},
  redirect: () => {
    throw new Error("REDIRECT /login");
  },
}));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requireActionUser: async () => ({ uid: ownerUid(), admin: true }) };
});
// A token store that behaves like token-core (as lane 8055's test): the gate's read returns the
// stored token, getValidAccessTokenFor rotates it once fewer than 60 s remain.
vi.mock("@/lib/auth", async () => {
  const { ownerUid } = await import("./owner-store");
  return {
    signIn: async () => {},
    signOut: async () => {},
    spotifyAccessTokenFor: async () => ({ uid: ownerUid(), accessToken: tok.access }),
    readSpotifyAccessToken: async () => ({ uid: ownerUid(), accessToken: tok.access }),
    getValidAccessTokenFor: async () => {
      if (Date.now() >= tok.expiresAt - 60_000) {
        tok.access = "t-new";
        tok.expiresAt = Date.now() + 3_600_000;
        tok.rotations++;
      }
      return { uid: ownerUid(), accessToken: tok.access };
    },
  };
});

const SENTINEL = "spotify:track:6sVK7RXMHRGxAefiqEGEbP";
const uri = (id: string) => `spotify:track:${id}`;

const rawFor = (u: string) => {
  const id = u.split(":")[2];
  return {
    id,
    uri: u,
    name: `song ${id}`,
    type: "track",
    is_local: false,
    duration_ms: 180_000,
    artists: [{ name: `artist ${id}` }],
    album: { name: "alb", images: [{ url: "640" }, { url: "300" }, { url: "64" }] },
  };
};

type Fail = (method: string, path: string, bearer: string | null) => Response | null;

function scriptedSpotify(opts: { current: string; queue: string[]; context?: string[]; fail?: Fail; latencyMs?: number }) {
  const p = {
    playing: opts.current as string | null,
    queue: [...opts.queue],
    context: [...(opts.context ?? [])],
    volume: 50,
    seeks: [] as { uri: string | null; ms: number }[],
    created: 0,
    saved: [] as string[],
    nexts: 0,
    volumePuts: [] as { at: number; status: number }[],
  };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const path = url.pathname.replace(/^\/v1/, "");
    const bearer = new Headers(init?.headers).get("authorization");
    if (opts.latencyMs) await new Promise((r) => setTimeout(r, opts.latencyMs));
    if (method === "POST" && path === "/me/player/next") p.nexts++;
    const forced = opts.fail?.(method, path, bearer);
    if (forced) {
      if (method === "PUT" && path === "/me/player/volume") p.volumePuts.push({ at: Date.now(), status: forced.status });
      return forced;
    }
    const ok = () => new Response(null, { status: 204 });
    if (method === "GET" && path === "/me/player") {
      if (!p.playing) return new Response(null, { status: 204 });
      return Response.json({
        is_playing: true,
        progress_ms: 42_000,
        item: rawFor(p.playing),
        device: { volume_percent: p.volume, is_private_session: false },
        context: null,
      });
    }
    if (method === "POST" && path === "/me/player/queue") {
      p.queue.push(url.searchParams.get("uri")!);
      return ok();
    }
    if (method === "POST" && path === "/me/player/next") {
      p.playing = p.queue.shift() ?? p.context.shift() ?? null;
      return ok();
    }
    if (method === "PUT" && path === "/me/player/play") return ok();
    if (method === "PUT" && path === "/me/player/seek") {
      p.seeks.push({ uri: p.playing, ms: Number(url.searchParams.get("position_ms")) });
      return ok();
    }
    if (method === "PUT" && path === "/me/player/volume") {
      p.volume = Number(url.searchParams.get("volume_percent"));
      p.volumePuts.push({ at: Date.now(), status: 204 });
      return ok();
    }
    if (method === "POST" && path === "/me/playlists") {
      p.created += 1;
      return Response.json({ id: "pl1" }, { status: 201 });
    }
    if (method === "POST" && path === "/playlists/pl1/items") {
      const body = JSON.parse(String(init?.body)) as { uris: string[] };
      p.saved.push(...body.uris);
      return Response.json({ snapshot_id: "s" }, { status: 201 });
    }
    return new Response(`unscripted ${method} ${path}`, { status: 500 });
  });
  return p;
}

async function settle<T>(pr: Promise<T>): Promise<{ ok: true; v: T } | { ok: false; e: unknown }> {
  const out = pr.then((v) => ({ ok: true as const, v }), (e) => ({ ok: false as const, e }));
  await vi.runAllTimersAsync();
  return out;
}

const show = (r: { ok: true; v: unknown } | { ok: false; e: unknown }) => JSON.stringify(r.ok ? r.v : String(r.e)).slice(0, 160);

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetModules();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("7909-2: a 429 mid-walk and the volume restore", () => {
  it("Retry-After 30 on the third skip: the walk stops there and the volume goes back to 50", async () => {
    vi.setSystemTime(new Date("2026-12-05T08:00:00Z"));
    let nexts = 0;
    let limitedUntil = 0;
    const p = scriptedSpotify({
      current: uri("cur"),
      queue: [uri("a"), uri("b"), uri("c"), uri("d"), uri("e")],
      context: [uri("z1")],
      fail: (method, path) => {
        if (method === "POST" && path === "/me/player/next" && ++nexts === 3) limitedUntil = Date.now() + 30_000;
        if (Date.now() < limitedUntil) {
          return new Response('{"error":{"status":429}}', { status: 429, headers: { "Retry-After": "30" } });
        }
        return null;
      },
    });
    const { spotifyClient } = await import("@/lib/spotify");
    const { ownerUid } = await import("./owner-store");
    const owner = ownerUid();
    const r = await settle(spotifyClient(owner, { uid: owner, accessToken: "test-token" }, false, "sim").saveQueue());
    console.log(
      `[7909-2] outcome=${show(r)} nexts=${p.nexts} created=${p.created} saved=${JSON.stringify(p.saved)} ` +
        `playing=${p.playing} volumePuts=${JSON.stringify(p.volumePuts)} volume=${p.volume}`,
    );
    expect(p.volume).toBe(50);
    // The restore was sent after the 30 s window, not into it.
    expect(p.volumePuts.at(-1)).toMatchObject({ status: 204 });
    expect(p.volumePuts.at(-1)!.at).toBeGreaterThanOrEqual(limitedUntil);
    // The walk stays on the fast client: it stops at the refused third skip (a, b collected) and does
    // not sleep through the 429 to walk c, d, e.
    expect(p.nexts).toBe(3);
    expect(p.playing).toBe(uri("b"));
    // The songs walked so far are saved (lane 8309's patient write).
    expect(r.ok).toBe(true);
    expect(p.saved).toEqual([uri("a"), uri("b")]);
    expect(p.queue).toContain(SENTINEL);
  });

  it("control: Retry-After 3 (under the fast client's 5 s cap) is ridden out by the walk itself", async () => {
    vi.setSystemTime(new Date("2026-12-05T09:00:00Z"));
    let nexts = 0;
    let limitedUntil = 0;
    const p = scriptedSpotify({
      current: uri("cur"),
      queue: [uri("a"), uri("b"), uri("c")],
      fail: (method, path) => {
        if (method === "POST" && path === "/me/player/next" && ++nexts === 3) limitedUntil = Date.now() + 3_000;
        if (Date.now() < limitedUntil) {
          return new Response('{"error":{"status":429}}', { status: 429, headers: { "Retry-After": "3" } });
        }
        return null;
      },
    });
    const { spotifyClient } = await import("@/lib/spotify");
    const { ownerUid } = await import("./owner-store");
    const owner = ownerUid();
    const r = await settle(spotifyClient(owner, { uid: owner, accessToken: "test-token" }, false, "sim").saveQueue());
    console.log(`[7909-2 control] outcome=${show(r)} saved=${JSON.stringify(p.saved)} playing=${p.playing} volume=${p.volume}`);
    expect(r.ok).toBe(true);
    expect(p.saved).toEqual([uri("a"), uri("b"), uri("c")]);
    expect(p.playing).toBe(uri("cur"));
    expect(p.volume).toBe(50);
  });
});

describe("8024-2 control (lane 8055): a token that expires mid-walk", () => {
  it("Save queue started on a token with 61 s left saves the whole queue and puts the volume back", async () => {
    vi.setSystemTime(new Date("2026-12-05T10:00:00Z"));
    tok.access = "t-old";
    tok.expiresAt = Date.now() + 61_000;
    tok.rotations = 0;
    let unauthorized = 0;
    const p = scriptedSpotify({
      current: uri("cur"),
      queue: Array.from({ length: 100 }, (_, i) => uri(`q${i}`)),
      latencyMs: 200,
      fail: (_method, _path, bearer) => {
        if (bearer === "Bearer t-old" && Date.now() >= tok.expiresAt) {
          unauthorized++;
          return Response.json({ error: { status: 401, message: "The access token expired" } }, { status: 401 });
        }
        return null;
      },
    });
    const { saveQueueAction } = await import("@/app/(app)/actions");
    const run = saveQueueAction(process.env.OWNER_UID as string);
    run.catch(() => {});
    await vi.runAllTimersAsync();
    const out = await run;
    console.log(
      `[8024-2 control] outcome=${JSON.stringify(out).slice(0, 160)} volume=${p.volume} 401s=${unauthorized} ` +
        `rotations=${tok.rotations} playing=${p.playing}`,
    );
    expect(p.volume).toBe(50);
    expect(unauthorized).toBe(0);
    expect(out).toMatchObject({ ok: true, count: 100 });
  });
});
