// The authz oracle's self-test (PLAN §6.4: a test that has never failed proves nothing). Each
// planted bug is an entry point broken the way a real one could be; observe() must call it
// "allow" for a principal whose cell says deny or isolated, which is what makes those cells
// fail. If a planted bug ever reads as deny, the oracle has lost its teeth.
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("./authz-context")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("./authz-context")).nextServerMock(await orig()));

import { cookies } from "next/headers";
import { decode } from "next-auth/jwt";
import { OWNER_UID, SECRETS, dump, installSpotify, observe, request, seedRem, spotifyCalls, type Principal } from "./authz-harness";
import { expectedObservations } from "./authz-cells";
import { ENTRIES } from "./authz-registry";
import { copy } from "../copy-text";

installSpotify();

// 70475-6: load db.ts, make the store's first open and seed it once under this hook's own timeout, and load the
// modules the cron-gate case imports, so no case's 15 s is spent on the cold start. Lane 70572 alone before this
// hook (load 44-69): case 1 9.4-17.3 s, the cron-gate case 12.6-15.0 s. With it (load 105-139): the hook
// 17.0-30.0 s, case 1 1.2-6.1 s, the cron-gate case 1.3-5.5 s. observe() reseeds per case.
// The cron-gate case no longer sees an import-time effect, so the hook checks for one itself (70421-6).
beforeAll(async () => {
  await seedRem();
  const before = await dump();
  const calls = spotifyCalls.length;
  await import("@/lib/auth");
  await import("@/lib/spotify");
  expect(await dump(), "auth or the Spotify layer wrote the store at import time").toBe(before);
  expect(spotifyCalls.slice(calls), "auth or the Spotify layer called Spotify at import time").toEqual([]);
}, 120_000);

// Rem's store, reached the way a bug would reach it: by naming the owner with no gate.
async function remStore() {
  const { forUser } = await import("@/lib/db");
  const { mintUid } = await import("@/lib/identity");
  return forUser(mintUid(OWNER_UID as string));
}

// Decodes the session cookie with the right secret and stops there: no identity check. Kept off
// src/lib/auth.ts so the planted bugs stay bugs whatever that file's own checks become.
async function cookieDecodes(): Promise<boolean> {
  const raw = (await cookies()).get("authjs.session-token")?.value;
  if (!raw) return false;
  return !!(await decode({ token: raw, secret: SECRETS.auth, salt: "authjs.session-token" }).catch(() => null));
}

const PLANTED: { name: string; as: Principal; fn: () => Promise<unknown> }[] = [
  {
    name: "a route with no gate serving the library index",
    as: "anon",
    fn: async () => {
      return Response.json(await (await remStore()).getLibraryIndex(null));
    },
  },
  {
    name: "a gate that checks the cookie is present instead of decoding it",
    as: "forged",
    fn: async () => {
      if (!(await cookies()).has("authjs.session-token")) return new Response(null, { status: 401 });
      return Response.json(await (await remStore()).getStoredPlaylists());
    },
  },
  {
    name: "a cron gate that accepts any Bearer header",
    as: "zenbookRecorder",
    fn: async () => {
      const req = request("/api/cron/sync");
      if (!req.headers.get("authorization")?.startsWith("Bearer ")) return new Response(null, { status: 401 });
      const { getValidAccessTokenFor } = await import("@/lib/auth");
      const { spotifyClient } = await import("@/lib/spotify");
      const uid = (await remStore()).uid;
      const t = await getValidAccessTokenFor(uid);
      await spotifyClient(uid, t!, false, "planted").currentlyPlaying();
      return Response.json({ ok: true });
    },
  },
  {
    name: "an action that writes before its gate refuses",
    as: "anon",
    fn: async () => {
      await (await remStore()).clearSpotifyTokens();
      return { ok: false, error: copy("ER16") };
    },
  },
  {
    name: "a gate that decodes the cookie but asks nothing about who it names (a revoked friend through)",
    as: "revoked",
    fn: async () => {
      if (!(await cookieDecodes())) return [];
      return (await remStore()).searchHistory("", 5);
    },
  },
  {
    name: "a route that hands the stored Spotify token to the browser",
    as: "friendA",
    fn: async () => {
      if (!(await cookieDecodes())) return new Response(null, { status: 401 });
      return Response.json({ token: (await (await remStore()).getSpotifyTokens())?.accessToken });
    },
  },
];

describe("planted bugs: the oracle reads each as allow", () => {
  for (const b of PLANTED) {
    it(b.name, async () => {
      const obs = await observe(b.as, b.fn);
      expect(obs.observed).toBe("allow");
      // …and the cell shapes that guard real entry points would reject it.
      const anyEntry = ENTRIES.find((e) => e.cells[b.as].target !== "allow" && !e.cells[b.as].today)!;
      expect(expectedObservations(anyEntry, { ...anyEntry.cells[b.as], today: undefined })).not.toContain("allow");
    });
  }
});
