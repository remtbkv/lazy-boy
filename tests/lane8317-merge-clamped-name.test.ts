// Lane 8317, finding 7910-1 (copied from audit 7910's red test lane7910-resources-findings.test.ts
// "7910-1" and extended). Resources.createPlaylist clamps the name it sends to 100 characters
// ("so the name we send is the name Spotify stores"), but it returned only the id, and
// mergePlaylists handed the unclamped joined name to mergeAction, which recorded it in the store
// and returned it for the toast. /playlists then showed a name Spotify does not hold until the next
// library scan. createPlaylist now returns the name it sent, and Merge, Save queue and Save compare
// diff record that name. A control under 100 characters keeps its name unchanged, and a compare
// diff sent a name past 100 (the dock clamps, the server action did not) records the clamped name.
//
// Real actions -> getSpotify -> Service -> Resources -> HttpClient over a scripted fetch; the store
// is the throwaway SQLite file from tests/setup.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

type Call = { url: string; method: string; body: unknown };
function scriptFetch(answer: (call: Call) => unknown) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      url: String(url),
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    return Response.json(answer(call));
  });
  return calls;
}

const plRaw = (id: string, name: string) => ({
  id,
  name,
  owner: { id: "me" },
  images: [],
  public: false,
  collaborative: false,
  items: { total: 1 },
  snapshot_id: `snap-${id}`,
});
const trackPage = (id: string) => ({
  items: [
    {
      item: {
        id,
        name: id,
        uri: `spotify:track:${id}`,
        type: "track",
        artists: [{ name: "a" }],
        album: { images: [] },
      },
    },
  ],
  next: null,
  total: 1,
});

// Two source playlists named `a` and `b`, merged into NEW.
function scriptMerge(a: string, b: string) {
  return scriptFetch((c) => {
    const path = c.url.replace("https://api.spotify.com/v1", "");
    if (path === "/playlists/PA") return plRaw("PA", a);
    if (path === "/playlists/PB") return plRaw("PB", b);
    if (path === "/playlists/PA/items?limit=100") return trackPage("ta");
    if (path === "/playlists/PB/items?limit=100") return trackPage("tb");
    if (path === "/me/playlists" && c.method === "POST") return { id: "NEW" };
    if (path === "/playlists/NEW/items" && c.method === "POST") return { snapshot_id: "s" };
    throw new Error(`unscripted ${c.method} ${path}`);
  });
}

const sentName = (calls: Call[]) =>
  (calls.find((c) => c.method === "POST" && c.url.endsWith("/me/playlists"))!.body as { name: string }).name;

async function storedName(id: string) {
  const { ownerStore } = await import("./owner-store");
  return (await ownerStore().getStoredPlaylists()).find((p) => p.id === id)?.name;
}

describe("lane 8317: a created playlist is recorded under the name Spotify stores (7910-1)", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("7910-1: Merge records and returns the clamped 100-character name, not the joined 123-character one", async () => {
    const calls = scriptMerge("A".repeat(60), "B".repeat(60));
    const { mergeAction } = await import("@/app/(app)/actions");
    const out = await mergeAction(process.env.OWNER_UID as string, ["PA", "PB"]);
    const sent = sentName(calls);
    const row = await storedName("NEW");
    console.log(
      `[8317 merge] sentToSpotify=${sent.length} chars returned=${out.ok ? out.name.length : "fail"} chars ` +
        `storedRow=${row ? row.length : "none"} chars`,
    );
    expect(out.ok).toBe(true);
    expect(sent.length).toBe(100);
    expect(sent).toBe(`${"A".repeat(60)} + ${"B".repeat(37)}`);
    expect(out.ok && out.name).toBe(sent);
    expect(row).toBe(sent);
  });

  it("control: a merge whose names join under 100 characters keeps the joined name", async () => {
    const calls = scriptMerge("Road trip", "Gym");
    const { mergeAction } = await import("@/app/(app)/actions");
    const out = await mergeAction(process.env.OWNER_UID as string, ["PA", "PB"]);
    expect(sentName(calls)).toBe("Road trip + Gym");
    expect(out.ok && out.name).toBe("Road trip + Gym");
    expect(await storedName("NEW")).toBe("Road trip + Gym");
  });

  it("Save compare diff sent a name past 100 characters records the clamped name it created", async () => {
    const calls = scriptFetch((c) => {
      const path = c.url.replace("https://api.spotify.com/v1", "");
      if (path === "/me/playlists" && c.method === "POST") return { id: "DIFF" };
      if (path === "/playlists/DIFF/items" && c.method === "POST") return { snapshot_id: "s" };
      throw new Error(`unscripted ${c.method} ${path}`);
    });
    const { saveCompareDiffAction } = await import("@/app/(app)/actions");
    const long = `${"C".repeat(70)} minus ${"D".repeat(50)}`;
    const out = await saveCompareDiffAction(process.env.OWNER_UID as string, long, ["spotify:track:t1"]);
    expect(out.ok).toBe(true);
    expect(sentName(calls)).toBe(long.slice(0, 100));
    expect(await storedName("DIFF")).toBe(long.slice(0, 100));
  });
});
