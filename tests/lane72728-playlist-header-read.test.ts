// Review of lane 72721 (Dec 23, 2026), item 5: the playlist page's header read for a playlist with
// no stored row (Rem's call 20 A) had no per-user limit, was made again on every visit and
// router.refresh(), and waited out a cooldown during render. Known answers:
//  - a second visit after a read that answered makes no call and shows the kept name;
//  - past the per-user limit (10 a minute) the page makes no call and shows "Playlist";
//  - a 429 on the read is not waited out (one call), and a render inside the cooldown it opened
//    makes no call. Last: it leaves client.ts's module-scoped cooldown set.
// Harness: tests/lane72721-q20-rowless-playlist-header.test.ts's (real page, throwaway store,
// scripted fetch, the gate mocked as the owner).
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearUserBuckets } from "@/lib/user-bucket";
import { ownerStore } from "./owner-store";
import { resetStore, track } from "./adversarial/helpers";
import { copy } from "./copy-text";

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({
  unstable_rethrow: () => {},
  redirect: () => {
    throw new Error("REDIRECT /login");
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requirePageUser: async () => ({ uid: ownerUid(), admin: true }) };
});
vi.mock("@/lib/auth", async () => {
  const { ownerUid } = await import("./owner-store");
  return { readSpotifyAccessToken: async () => ({ uid: ownerUid(), accessToken: "t" }) };
});

const store = ownerStore();

type El = ReactElement<Record<string, unknown> & { children?: unknown }>;
function all(node: unknown, out: El[] = []): El[] {
  if (Array.isArray(node)) {
    for (const n of node) all(n, out);
    return out;
  }
  if (!node || typeof node !== "object" || !("props" in node)) return out;
  const el = node as El;
  out.push(el);
  all(el.props?.children, out);
  return out;
}
function text(node: unknown): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  if (typeof node === "object" && "props" in node) return text((node as El).props.children);
  return "";
}
const h1 = (root: unknown) => all(root).filter((e) => e.type === "h1").map((e) => text(e.props.children))[0];

// GET /playlists/{id} answers `status` with the playlist named for its id; anything else 500.
function scripted(status = 200, retryAfter = "0") {
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const path = new URL(String(input instanceof Request ? input.url : input)).pathname.replace("/v1", "");
    calls.push(path);
    const m = /^\/playlists\/([^/]+)$/.exec(path);
    if (m && status === 200) {
      return Response.json({
        id: m[1],
        name: `Live ${m[1]}`,
        owner: { id: "someone" },
        images: [],
        items: { total: 9 },
        snapshot_id: "snap-live",
      });
    }
    if (m) {
      return Response.json({ error: { status, message: "x" } }, { status, headers: { "Retry-After": retryAfter } });
    }
    return Response.json({ error: { status: 500, message: "unscripted" } }, { status: 500 });
  });
  return calls;
}

const { default: Page } = await import("@/app/(app)/playlists/[id]/page");
const page = (id: string) => Page({ params: Promise.resolve({ id }) });

describe("review of 72721, item 5: the row-less header read", () => {
  beforeEach(async () => {
    await resetStore();
    clearUserBuckets();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("a second visit after an answered read makes no call", async () => {
    await store.storePlaylistTracks("road", [track("A")], "snap-old");
    const calls = scripted();
    expect(h1(await page("road"))).toBe("Live road");
    expect(calls).toEqual(["/playlists/road"]);
    expect(h1(await page("road"))).toBe("Live road");
    expect(calls).toEqual(["/playlists/road"]);
  });

  it("past the per-user limit the page makes no call and shows Playlist", async () => {
    const ids = Array.from({ length: 11 }, (_, i) => `lim${i}`);
    for (const id of ids) await store.storePlaylistTracks(id, [track(`t${id}`)], `snap-${id}`);
    const calls = scripted();
    for (const id of ids.slice(0, 10)) await page(id);
    expect(calls.length).toBe(10);
    expect(h1(await page("lim10"))).toBe(copy("PD2"));
    expect(calls.length).toBe(10);
  });

  // Last: the 429 opens client.ts's module-scoped cooldown.
  it("a 429 is not waited out, and a render inside its cooldown makes no call", async () => {
    await store.storePlaylistTracks("slow", [track("A")], "snap-s");
    await store.storePlaylistTracks("slow2", [track("B")], "snap-s2");
    const calls = scripted(429, "3");
    const t0 = Date.now();
    expect(h1(await page("slow"))).toBe(copy("PD2"));
    expect(calls).toEqual(["/playlists/slow"]);
    expect(h1(await page("slow2"))).toBe(copy("PD2"));
    expect(calls).toEqual(["/playlists/slow"]);
    expect(Date.now() - t0).toBeLessThan(2_000);
  });
});
