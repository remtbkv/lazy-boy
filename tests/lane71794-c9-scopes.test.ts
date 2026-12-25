// Lane 71794, Spotify-terms change 71779 C9 (Developer Terms V.3: "You will only request the data you
// need to operate your SDA"). Known answer: the consent asks for exactly these eleven scopes, and
// `user-read-playback-position` is not among them, nor (lane 72777) `user-read-currently-playing`. Spotify's scopes page: "Endpoints that require the
// `user-read-playback-position` scope: None." and the field it adds is `resume_point` on episode
// objects, which src/ never reads. The two profile scopes stay until the reduced-scope probe
// (me_keys_reduced.json, PLAN §12.1) shows account_id arrives without them.
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SRC = path.resolve(__dirname, "../src");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p));
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

describe("71779 C9: the scopes the app asks for", () => {
  it("are exactly the eleven the app uses, in order, without user-read-playback-position", async () => {
    const { spotifyScopes } = await import("@/lib/scopes");
    expect(spotifyScopes().split(" ")).toEqual([
      "user-read-private",
      "user-read-email",
      "user-library-read",
      "user-library-modify",
      "playlist-read-private",
      "playlist-read-collaborative",
      "playlist-modify-private",
      "playlist-modify-public",
      "user-read-playback-state",
      "user-modify-playback-state",
      "user-read-recently-played",
    ]);
    expect(spotifyScopes(true)).not.toContain("user-read-playback-position");
  });

  it("keep the profile scopes: no reduced-scope probe has shown account_id without them", async () => {
    const { DROP_PROFILE_SCOPES } = await import("@/lib/scopes");
    expect(DROP_PROFILE_SCOPES).toBe(false);
  });

  it("drop nothing src/ reads: no source file reads resume_point or episode endpoints", () => {
    // scopes.ts names the field in its comment on why the scope went.
    const hits = sourceFiles(SRC)
      .filter((f) => path.basename(f) !== "scopes.ts")
      .filter((f) => /resume_point|\/me\/episodes|\/me\/shows/.test(readFileSync(f, "utf8")));
    expect(hits).toEqual([]);
  });
});
