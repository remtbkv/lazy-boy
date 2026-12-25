// Lane 70242, finding 70159-2 (ported from audit 70159's lane70159-shared-helpers.test.ts, U1). Every other
// action test mocks next/navigation with a no-op unstable_rethrow, so fail()'s first line in
// (app)/actions.ts ("Rethrow Next's internals, map only real errors", GOTCHAS "Server actions must rethrow
// Next's control-flow errors") was held by no test: deleting it passed the full suite, though a dead token
// row would then toast a literal "NEXT_REDIRECT" instead of sending the user to /login. This file runs the
// REAL next/navigation: getSpotify's redirect("/login") must leave each action as Next's redirect error, not
// as a result. Control: a real Spotify error (404) is still mapped to { ok: false }, with or without the line.
//
// Real actions -> getSpotify -> the real redirect; the store is the throwaway SQLite file from
// tests/setup.ts. No Spotify call is made by the redirect cases.
import { afterEach, describe, expect, it, vi } from "vitest";

const token = vi.hoisted(() => ({ value: null as null | { uid: string; accessToken: string } }));

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("@/lib/require-user", async () => {
  const { ownerUid } = await import("./owner-store");
  return { requireActionUser: async () => ({ uid: ownerUid(), admin: true }) };
});
vi.mock("@/lib/auth", async () => {
  const t = async () => token.value;
  return {
    signIn: async () => {},
    signOut: async () => {},
    spotifyAccessTokenFor: t,
    readSpotifyAccessToken: t,
    getValidAccessTokenFor: t,
  };
});

// Next marks its redirect error with a digest "NEXT_REDIRECT;<type>;<url>;<status>;".
async function outcome(p: Promise<unknown>): Promise<string> {
  try {
    return `answered ${JSON.stringify(await p)}`;
  } catch (e) {
    return `threw ${String((e as { digest?: string }).digest ?? e)}`;
  }
}

type Actions = typeof import("@/app/(app)/actions");

describe("70159-2: fail() rethrows Next's redirect (real next/navigation)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["mergeAction", (a: Actions) => a.mergeAction(process.env.OWNER_UID as string, ["l70242a", "l70242b"])],
    ["subtractPreviewAction", (a: Actions) => a.subtractPreviewAction(process.env.OWNER_UID as string, "l70242a", [{ id: "l70242b", name: "B" }])],
    ["saveCompareDiffAction", (a: Actions) => a.saveCompareDiffAction(process.env.OWNER_UID as string, "A minus B", ["spotify:track:x"])],
    ["removeFromPlaylistAction", (a: Actions) => a.removeFromPlaylistAction(process.env.OWNER_UID as string, "l70242a", "spotify:track:x", 0)],
  ])("%s with no token row leaves as the /reconnect redirect (production's decision 20; /login on main), not a NEXT_REDIRECT toast", async (_name, call) => {
    token.value = null;
    vi.stubGlobal("fetch", async () => new Response("no Spotify call expected", { status: 500 }));
    const out = await outcome(call(await import("@/app/(app)/actions")));
    expect(out).toMatch(/^threw NEXT_REDIRECT;.*\/reconnect/);
  });

  it("control: a real Spotify error still answers { ok: false } instead of throwing", async () => {
    const { ownerUid } = await import("./owner-store");
    token.value = { uid: ownerUid(), accessToken: "t" };
    vi.stubGlobal("fetch", async () => Response.json({ error: { status: 404, message: "gone" } }, { status: 404 }));
    const { mergeAction } = await import("@/app/(app)/actions");
    const out = await outcome(mergeAction(process.env.OWNER_UID as string, ["l70242c", "l70242d"]));
    expect(out).toMatch(/^answered \{"ok":false,"error":/);
  });
});
