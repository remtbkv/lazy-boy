// Review of lane 72721 (Dec 23, 2026), items 4 and 6.
//  4. A 404 on a playlist read says "That playlist no longer exists." only for a playlist the app
//     knew was readable (the user owns its stored row, or its tracks were read before): Spotify
//     also answers 404 for a playlist it does not serve this app. A stored row of another owner is
//     FORBIDDEN_PLAYLIST; a playlist the app knows nothing of is SOMETHING_WENT_WRONG.
//  6. fail() shows the app's own sentences only; any other non-Spotify error ("fetch failed") is
//     SOMETHING_WENT_WRONG for the user and a scrubbed server-error row on the server.
// Real actions -> getSpotify -> Service -> Resources -> HttpClient over a scripted fetch; the store
// is the throwaway SQLite file from tests/setup.ts. Harness: tests/lane72721-q3-plain-refusals.test.ts.
import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FORBIDDEN_PLAYLIST, PLAYLIST_GONE, SOMETHING_WENT_WRONG } from "@/lib/spotify/messages";
import { ownerStore } from "./owner-store";
import { resetStore, track } from "./adversarial/helpers";
import { copy } from "./copy-text";

vi.mock("next/server", () => ({
  after: (cb: () => unknown) => {
    pending.push(Promise.resolve().then(cb));
  },
}));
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
vi.mock("@/lib/auth", async () => {
  const { ownerUid } = await import("./owner-store");
  const t = async () => ({ uid: ownerUid(), accessToken: "t" });
  return {
    signIn: async () => {},
    signOut: async () => {},
    spotifyAccessTokenFor: t,
    readSpotifyAccessToken: t,
    getValidAccessTokenFor: t,
  };
});

const pending: Promise<unknown>[] = [];
const store = ownerStore();
const ME = "me72728";
const notFound = { error: { status: 404, message: "Resource not found" } };

// Every GET of a playlist or its items answers 404; a path in `throws` makes fetch throw instead.
function scripted(throws: RegExp | null = null) {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const path = url.pathname.replace("/v1", "");
    if (throws?.test(path)) throw new TypeError("fetch failed");
    if (path.startsWith("/playlists/")) return Response.json(notFound, { status: 404 });
    return new Response("unscripted", { status: 500 });
  });
}

async function settle<T>(p: Promise<T>): Promise<T> {
  await vi.runAllTimersAsync();
  const out = await p;
  await Promise.all(pending.splice(0));
  return out;
}

async function serverErrors(): Promise<{ page: string; meta: string }[]> {
  const c = createClient({ url: process.env.TURSO_DATABASE_URL as string });
  try {
    const r = await c.execute("SELECT page, meta FROM client_metrics WHERE event = 'server-error' ORDER BY id");
    return r.rows.map((x) => ({ page: String(x.page), meta: String(x.meta) }));
  } catch {
    return [];
  } finally {
    c.close();
  }
}

// The library: "base" (owned, tracks stored), "owned404" (owned, no tracks), "theirs404" (Spotify's,
// followed, no tracks). "read404" has stored tracks and no row (opened by link once).
async function seed() {
  await store.storePlaylists(
    [
      { id: "base", name: copy("CP1"), ownerId: ME, image: null, trackCount: 2 },
      { id: "owned404", name: "Owned", ownerId: ME, image: null, trackCount: 3 },
      { id: "theirs404", name: "Discover Weekly", ownerId: "spotify", image: null, trackCount: 30 },
    ],
    ME,
  );
  await store.storePlaylistTracks("base", [track("a"), track("b")], "snap-base");
  await store.storePlaylistTracks("read404", [track("c")], "snap-read");
}

describe("review of 72721, item 4: which 404 says the playlist no longer exists", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    await resetStore();
    await seed();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("Merge: a source the app knows nothing of is the vague sentence", async () => {
    scripted();
    const { mergeAction } = await import("@/app/(app)/actions");
    expect(await settle(mergeAction(process.env.OWNER_UID as string, ["unknown404", "base"]))).toEqual({ ok: false, error: SOMETHING_WENT_WRONG });
  });

  it("Merge: a followed playlist of another owner is the cannot-read sentence", async () => {
    scripted();
    const { mergeAction } = await import("@/app/(app)/actions");
    expect(await settle(mergeAction(process.env.OWNER_UID as string, ["theirs404", "base"]))).toEqual({ ok: false, error: FORBIDDEN_PLAYLIST });
  });

  it("(control) Merge: an owned source is gone", async () => {
    scripted();
    const { mergeAction } = await import("@/app/(app)/actions");
    expect(await settle(mergeAction(process.env.OWNER_UID as string, ["owned404", "base"]))).toEqual({ ok: false, error: PLAYLIST_GONE });
  });

  it("Subtract: a pick the app knows nothing of is the vague sentence", async () => {
    scripted();
    const { subtractPreviewAction } = await import("@/app/(app)/actions");
    const out = await settle(subtractPreviewAction(process.env.OWNER_UID as string, "base", [{ id: "unknown404", name: "X" }]));
    expect(out).toEqual({ ok: false, error: SOMETHING_WENT_WRONG });
  });

  it("(control) Subtract: an owned pick is gone", async () => {
    scripted();
    const { subtractPreviewAction } = await import("@/app/(app)/actions");
    const out = await settle(subtractPreviewAction(process.env.OWNER_UID as string, "base", [{ id: "owned404", name: "X" }]));
    expect(out).toEqual({ ok: false, error: PLAYLIST_GONE });
  });

  it("Resume: Spotify's own playlist is the cannot-read sentence", async () => {
    scripted();
    const { resumePlaylistAction } = await import("@/app/(app)/actions");
    expect(await settle(resumePlaylistAction(process.env.OWNER_UID as string, "theirs404"))).toEqual({ ok: false, error: FORBIDDEN_PLAYLIST });
  });

  it("Resume: a playlist the app knows nothing of is the vague sentence", async () => {
    scripted();
    const { resumePlaylistAction } = await import("@/app/(app)/actions");
    expect(await settle(resumePlaylistAction(process.env.OWNER_UID as string, "unknown404"))).toEqual({ ok: false, error: SOMETHING_WENT_WRONG });
  });

  it("Clean: a target the app knows nothing of is the vague sentence", async () => {
    await store.setLibrarySyncedAt();
    scripted();
    const { startCleanAction } = await import("@/app/(app)/actions");
    expect(await settle(startCleanAction(process.env.OWNER_UID as string, "unknown404", false))).toEqual({ ok: false, error: SOMETHING_WENT_WRONG });
  });

  it("(control) Clean: a target whose tracks were read before is gone", async () => {
    await store.setLibrarySyncedAt();
    scripted();
    const { startCleanAction } = await import("@/app/(app)/actions");
    expect(await settle(startCleanAction(process.env.OWNER_UID as string, "read404", false))).toEqual({ ok: false, error: PLAYLIST_GONE });
  });
});

describe("review of 72721, item 6: fail() never shows a non-Spotify error's text", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    await resetStore();
    await seed();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("a dropped connection is the vague sentence, and the server logs its text", async () => {
    scripted(/^\/playlists\/fetchfail72728$/);
    const { mergeAction } = await import("@/app/(app)/actions");
    const out = await settle(mergeAction(process.env.OWNER_UID as string, ["fetchfail72728", "base"]));
    expect(out).toEqual({ ok: false, error: SOMETHING_WENT_WRONG });
    const row = (await serverErrors()).find((r) => r.page === "action:merge" && r.meta.includes("fetch failed"));
    expect(row?.meta).toBe("TypeError: fetch failed");
  });

  it("(control) the app's own sentence is still shown", async () => {
    const { mergeAction } = await import("@/app/(app)/actions");
    expect(await settle(mergeAction(process.env.OWNER_UID as string, ["base"]))).toEqual({ ok: false, error: copy("ER30") });
  });
});
