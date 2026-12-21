// Lane 70524: what `/` (src/app/page.tsx) does for each visitor. The authz map's "page /" cells
// only assert allow/deny, so a redirect target other than /login (say /playlists) would pass them.
// This pins the target: every visitor, signed in or not, gets NEXT_REDIRECT to /home, with no
// store write and no Spotify call. A signed-out visitor is sent on to /login by /home's own gate
// (requirePageUser), not by this page.
// [Lane 72094: still so for every visitor here, none of whom holds a request cookie; a browser
// waiting to be let in gets its sign-up screen (lane72094-one-button-signup.test.ts).]
import { beforeAll, describe, expect, it, vi } from "vitest";
import { become, dump, installSpotify, run, seedRem, spotifyCalls, type Principal } from "./authz-harness";

vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));

installSpotify();

beforeAll(async () => {
  await import("@/app/page");
}, 120_000);

const VISITORS: Principal[] = ["anon", "rem", "friendA", "staleLogout", "forged"];

describe("page / (src/app/page.tsx)", () => {
  for (const p of VISITORS) {
    it(`${p} → redirect /home, no read, no write, no Spotify call`, async () => {
      await seedRem();
      await become(p);
      const before = await dump();
      const calls = spotifyCalls.length;
      const out = await run(async () => (await import("@/app/page")).default({ searchParams: Promise.resolve({}) }));
      expect(out).toEqual({ kind: "redirect", to: "/home" });
      expect(await dump()).toBe(before);
      expect(spotifyCalls.slice(calls)).toEqual([]);
    });
  }
});
