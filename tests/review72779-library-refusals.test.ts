// Review 72779 of fix/72777-jan7 (e7ae47fc). Each test states what should hold and fails on the branch.
// Global fetch is scripted; nothing reaches Spotify. The 429 case runs last (client.ts's cooldown stays set).
import { readFileSync } from "node:fs";
import path from "node:path";
import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Service } from "@/lib/spotify/service";
import { TRY_AGAIN_SHORTLY } from "@/lib/spotify/messages";

const pending: Promise<unknown>[] = [];
vi.mock("next/server", () => ({ after: (cb: () => unknown) => void pending.push(Promise.resolve().then(cb)) }));
vi.mock("next/navigation", () => ({ unstable_rethrow: () => {}, redirect: () => { throw new Error("REDIRECT"); } }));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requireActionUser: async () => ({ uid: ownerUid(), admin: true }) };
});
vi.mock("@/lib/auth", async () => {
  const { ownerUid } = await import("./owner-store");
  const t = async () => ({ uid: ownerUid(), accessToken: "t" });
  return { signIn: async () => {}, signOut: async () => {}, spotifyAccessTokenFor: t, readSpotifyAccessToken: t, getValidAccessTokenFor: t };
});

const TRACK = "4uLU6hMCjMI75M1A2tKUQC";
const LIST = "37i9dQZF1DXcBWIGoYBM5M";
function spotify(library: number, message: string) {
  const urls: string[] = [];
  const err = (status: number, m: string) =>
    Response.json({ error: { status, message: m } }, { status, headers: status === 429 ? { "Retry-After": "1" } : {} });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input));
    urls.push(String(input));
    if (u.pathname === "/v1/me/library") return library === 200 ? new Response(null, { status: 200 }) : err(library, message);
    if (u.pathname === "/v1/me/playlists" && init?.method === "POST") return Response.json({ id: LIST }, { status: 201 });
    return err(500, "fill failed");
  });
  return urls;
}
async function settle<T>(p: Promise<T>) {
  const out = p.then((value) => ({ value, error: undefined as unknown }), (error: unknown) => ({ value: undefined, error }));
  await vi.runAllTimersAsync();
  const r = await out;
  await Promise.all(pending.splice(0));
  return r;
}
async function serverErrors(): Promise<string[]> {
  const c = createClient({ url: process.env.TURSO_DATABASE_URL as string });
  try {
    return (await c.execute("SELECT page, meta FROM client_metrics WHERE event = 'server-error'")).rows.map((r) => `${r.page} ${r.meta}`);
  } catch {
    return [];
  } finally {
    c.close();
  }
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("review 72779", () => {
  it("R1a: a refused Save to Liked Songs logs Spotify's status and body, as every fail() action does", async () => {
    spotify(400, "marker-save invalid URI");
    const { saveToLikedAction } = await import("@/app/(app)/actions");
    expect((await settle(saveToLikedAction(process.env.OWNER_UID as string, TRACK))).value).toMatchObject({ ok: false });
    expect((await serverErrors()).filter((r) => r.includes("marker-save"))).toHaveLength(1);
  });

  it("R1b: a refused unfollow of a failed fill leaves its reason somewhere", async () => {
    const logged = [vi.spyOn(console, "error"), vi.spyOn(console, "warn")].map((s) => s.mockImplementation(() => {}));
    spotify(400, "marker-unfollow invalid URI");
    await settle(new Service("t").createFilled("Mix", [`spotify:track:${TRACK}`]));
    const seen = [...logged.flatMap((s) => s.mock.calls.map((c) => c.map(String).join(" "))), ...(await serverErrors())];
    expect(seen.filter((r) => r.includes("marker-unfollow"))).not.toEqual([]);
  });

  it("R2: one id stays one URI once Spotify decodes the query and splits it on commas", async () => {
    const urls = spotify(200, "");
    await settle(new Service("t").saveTrack(`${TRACK},spotify:playlist:${LIST}`));
    const sent = urls.filter((u) => u.includes("/me/library")).map((u) => new URL(u).searchParams.get("uris")!.split(","));
    expect(sent.every((uris) => uris.length === 1)).toBe(true); // refusing to send at all also passes
  });

  it("R4: no method in resources.ts names an endpoint the Feb 2026 changelog removed", () => {
    const code = readFileSync(path.resolve(__dirname, "../src/lib/spotify/resources.ts"), "utf8")
      .split("\n").map((l, i) => `${i + 1}:${l.trim()}`).filter((l) => !/^\d+:(\/\/|\/?\*)/.test(l));
    expect(code.filter((l) => /`\/users\/\$\{/.test(l))).toEqual([]);
  });

  it("R1c: a rate-limited Save to Liked Songs says to try again shortly, as the other actions do", async () => {
    spotify(429, "limited");
    const { saveToLikedAction } = await import("@/app/(app)/actions");
    expect((await settle(saveToLikedAction(process.env.OWNER_UID as string, TRACK))).value).toEqual({ ok: false, error: TRY_AGAIN_SHORTLY });
  });
});
