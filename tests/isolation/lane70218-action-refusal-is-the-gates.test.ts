// Lane 70218 (finding 70154-5, ported from lane 70154's mutant 16 and 17 pin). The authz map's
// oracle reads any `{ ok: false }` as deny (authz-harness.ts refusedByDefault), so an action whose
// gate check is dropped or narrowed (`if ("ok" in user) return user;` removed, or only an
// unavailable gate returned) still passed every cell: the caller falls through with `user.uid`
// undefined, and forUser / getSpotify throw on it, which fail() turns into `{ ok: false, error:
// <that message> }`. No data is reached in Phase 1, but the refused caller sees the internal error
// text ("no database is mapped to user undefined") in place of the gate's answer, and the next
// phase's mapping is all that stands between that fall-through and a read. This pins that a
// refused caller gets the gate's own refusal, byte for byte, from every non-auth action in
// actions.ts. The control does the same for an unavailable gate (the retry answer), which a check
// narrowed to `&& user.retry` still returns.
//
// Stubbed: the gate, next/server, next/navigation, next/cache, fetch (any call fails the test).
// Real: actions.ts, db.ts on the throwaway store.
import { describe, expect, it, vi } from "vitest";

const REFUSED = { ok: false as const, error: "Not authenticated" };
const UNAVAILABLE = { ok: false as const, error: "Session check unavailable, try again", retry: true as const };

const gate = vi.hoisted(() => ({ answer: null as unknown }));

vi.mock("next/server", () => ({ after: () => {} }));
vi.mock("next/navigation", () => ({
  unstable_rethrow: () => {},
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {}, unstable_cache: (f: unknown) => f }));
vi.mock("@/lib/require-user", () => ({
  requireActionUser: async () => ({ ...(gate.answer as object) }),
  requireRouteUser: async () => new Response(null, { status: 401 }),
  RetryableAuthError: class extends Error {},
}));

const fetches: string[] = [];
vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
  fetches.push(String(input));
  throw new Error("no network in this test");
});

const ACTIONS: [string, unknown[]][] = [
  ["mergeAction", [["pl-1", "pl-2"]]],
  ["saveQueueAction", []],
  ["subtractPreviewAction", ["pl-1", [{ id: "pl-2", name: "other" }]]],
  ["saveCompareDiffAction", ["x", ["spotify:track:t1"]]],
  ["addToQueueAction", ["spotify:track:t1"]],
  ["playTrackAction", ["spotify:track:t1"]],
  ["playFromPlaylistAction", ["pl-1", "spotify:track:t1"]],
  ["playPlaylistAction", ["pl-1"]],
  ["saveToLikedAction", ["t1"]],
  ["removeFromPlaylistAction", ["pl-1", "spotify:track:t1", 0]],
  ["playerSetPlayingAction", [true]],
  ["playPlaylistTrackAction", ["pl-1", "spotify:track:t1"]],
  ["resumePlaylistAction", ["pl-1"]],
  ["startCleanAction", ["pl-1"]],
  ["deletePlaylistAction", ["pl-1"]],
  ["trackMenuAction", ["song", "artist"]],
];

async function run(name: string, args: unknown[]): Promise<unknown> {
  const mod = (await import("@/app/(app)/actions")) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  fetches.length = 0;
  return mod[name](...args);
}

describe("a refused caller gets the gate's refusal from every action", () => {
  for (const [name, args] of ACTIONS) {
    it(name, async () => {
      gate.answer = REFUSED;
      expect(await run(name, args)).toEqual(REFUSED);
      expect(fetches).toEqual([]);
    });
  }
});

describe("control: an unavailable gate's retry answer is passed through by every action", () => {
  for (const [name, args] of ACTIONS) {
    it(name, async () => {
      gate.answer = UNAVAILABLE;
      expect(await run(name, args)).toEqual(UNAVAILABLE);
      expect(fetches).toEqual([]);
    });
  }
});
