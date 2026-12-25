// Lane 71721: two things the first friend's sign-up needs, pinned on the merged line (converge/final).
//
// QUEUE 70119-3: local main's userinfo.ts mapped every non-OK /v1/me answer to "not registered", so a
// passing 429 or 503 told an allowlisted person their account was not on Spotify's list. Production's
// version (taken by the merge) tells the 403 apart; this pins it, through to the sign-in's redirect code
// and the text /login shows for it.
//
// 71711 gap 4: a line without Phases 2-4a has no sign-up at all. The deployed line must carry
// scripts/invite.mjs and must not carry local main's src/lib/owner.ts (Phase 1's single-owner gate).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loginErrorMessage } from "@/lib/login-error";
import { SPOTIFY_NOT_REGISTERED, SPOTIFY_UNAVAILABLE, spotifyUserinfo } from "@/lib/spotify/userinfo";
import { copy } from "./copy-text";

const ROOT = path.resolve(__dirname, "..");

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("70119-3: a 429 or a 503 on /v1/me is not 'not registered'", () => {
  it.each([429, 503])("a %i becomes the unavailable profile, never the not-registered one", async (status) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const headers = status === 429 ? { "retry-after": "5" } : undefined;
    vi.stubGlobal("fetch", vi.fn(async () => new Response("try later", { status, headers })));
    const p = await spotifyUserinfo({ tokens: { access_token: "at" } });
    expect(p.id).not.toBe(SPOTIFY_NOT_REGISTERED);
    expect(p.id).toBe(SPOTIFY_UNAVAILABLE);
  });

  it("only the 403 is not-registered", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async () => new Response("The user is not registered for this application.", { status: 403 })));
    expect((await spotifyUserinfo({ tokens: { access_token: "at" } })).id).toBe(SPOTIFY_NOT_REGISTERED);
  });

  it("the sign-in sends each profile to its own /login code, and the unavailable text says nothing of the allowlist", () => {
    const auth = readFileSync(path.join(ROOT, "src/lib/auth.ts"), "utf8");
    // 71732 L1: with a request cookie the 403 landed on /join?error=spotify instead; lane 72094: on
    // "/" (SPOTIFY_REFUSED_HOME, "/?from=spotify") under SIGNUPS=invite, cookie or not.
    expect(auth).toContain(
      'if (profile?.id === SPOTIFY_NOT_REGISTERED) return signupsMode() === "invite" ? SPOTIFY_REFUSED_HOME : "/login?error=SpotifyNotRegistered";',
    );
    expect(auth).toContain('if (profile?.id === SPOTIFY_UNAVAILABLE) return "/login?error=SpotifyUnavailable";');
    const said = loginErrorMessage("SpotifyUnavailable") ?? "";
    expect(said).toBe(copy("AU8"));
    expect(said).not.toMatch(/development mode|owner has added|not registered|allowlist/i);
  });
});

describe("71711 gap 4: the line carries sign-up and not Phase 1's owner gate", () => {
  const srcFiles = (dir: string): string[] =>
    readdirSync(dir).flatMap((n) => {
      const p = path.join(dir, n);
      return statSync(p).isDirectory() ? srcFiles(p) : /\.(ts|tsx|mjs|js)$/.test(n) ? [p] : [];
    });

  it("scripts/invite.mjs and the join routes are present", () => {
    for (const f of ["scripts/invite.mjs", "src/app/api/join/route.ts", "src/app/api/join/link/route.ts", "src/app/(auth)/join/page.tsx", "src/lib/app-db.ts"]) {
      expect(existsSync(path.join(ROOT, f)), f).toBe(true);
    }
  });

  it("src/lib/owner.ts is absent, and nothing under src/ or scripts/ imports an owner module", () => {
    expect(existsSync(path.join(ROOT, "src/lib/owner.ts"))).toBe(false);
    const importsOwner = /from\s+["'](?:@\/lib\/owner|(?:\.{1,2}\/)+(?:lib\/)?owner)(?:\.ts)?["']|import\(\s*["']@\/lib\/owner["']\s*\)/;
    const hits = [...srcFiles(path.join(ROOT, "src")), ...srcFiles(path.join(ROOT, "scripts"))].filter((f) => importsOwner.test(readFileSync(f, "utf8")));
    expect(hits.map((f) => path.relative(ROOT, f))).toEqual([]);
  });
});
