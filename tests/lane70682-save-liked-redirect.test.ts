// Lane 70682 (hand mutants over (app)/actions.ts since lane 70159). saveToLikedAction's catch is the one
// catch in actions.ts that never reaches fail(): it answers "Couldn't save to Liked Songs." for anything
// that is not a 403. So its own `unstable_rethrow(e);` is the only thing that lets getSpotify's
// redirect("/login") (a dead token row) leave as Next's redirect. [Lane 72780: it now calls fail() after that line, to
// log the refusal, and fail() rethrows too.] Dropping that line passed the full suite:
// lane70242-fail-rethrows-control-flow.test.ts covers the actions whose catch ends in fail(), and every
// other test mocks next/navigation with a no-op unstable_rethrow. GOTCHAS "Server actions must rethrow
// Next's control-flow errors"; CONVENTIONS "a catch that maps an error to a result calls
// `unstable_rethrow` first, directly or through `fail()`".
// Harness as lane70242: the REAL next/navigation; the store is the throwaway SQLite file from tests/setup.ts.
import { afterEach, describe, expect, it, vi } from "vitest";
import { copy } from "./copy-text";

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

async function outcome(p: Promise<unknown>): Promise<string> {
  try {
    return `answered ${JSON.stringify(await p)}`;
  } catch (e) {
    return `threw ${String((e as { digest?: string }).digest ?? e)}`;
  }
}

describe("70682: Save to Liked with no token row leaves as the /reconnect redirect (production's decision 20; /login on main) (real next/navigation)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("saveToLikedAction with no token row throws Next's /reconnect redirect, not the couldn't-save toast", async () => {
    token.value = null;
    vi.stubGlobal("fetch", async () => new Response("no Spotify call expected", { status: 500 }));
    const { saveToLikedAction } = await import("@/app/(app)/actions");
    expect(await outcome(saveToLikedAction(process.env.OWNER_UID as string, "l70682liked"))).toMatch(/^threw NEXT_REDIRECT;.*\/reconnect/);
  });

  it("control: a Spotify failure still answers the couldn't-save sentence", async () => {
    const { ownerUid } = await import("./owner-store");
    token.value = { uid: ownerUid(), accessToken: "t" };
    vi.stubGlobal("fetch", async () => Response.json({ error: { status: 404, message: "gone" } }, { status: 404 }));
    const { saveToLikedAction } = await import("@/app/(app)/actions");
    expect(await outcome(saveToLikedAction(process.env.OWNER_UID as string, "l70682liked"))).toBe(
      `answered ${JSON.stringify({ ok: false, error: copy("ER28") })}`,
    );
  });
});
