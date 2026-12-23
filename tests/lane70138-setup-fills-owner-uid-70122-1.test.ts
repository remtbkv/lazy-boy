// Lane 70138, finding 70122-1 (ported from lane 70122's red test). scripts/setup.mjs
// (`npm run setup`, README step 2) filled AUTH_SECRET alone and left OWNER_UID blank, yet said
// only the Spotify Client ID and Secret were left to paste. Since multi-user Phase 1 an unset or
// malformed OWNER_UID refuses every sign-in (src/lib/auth.ts signIn), so a new user who followed
// README could not sign in. The fill now writes a uid-shaped OWNER_UID (identity.ts newUid's
// alphabet) where the copied line is blank, and never overwrites a value already set.
//
// Lane 71473, finding 70429-12: owner.ts now refuses every sign-in when neither SPOTIFY_OWNER_ID
// nor a stored me_id exists, and a new install has no me_id, so setup's closing message (and
// .env.example) must tell the user to set SPOTIFY_OWNER_ID instead of "that's all you need".
//
// setup.mjs runs as a child process with its cwd in a scratch directory under TMPDIR holding a
// copy of .env.example. No env file is loaded, no store and no network.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { processEnv } from "./child-env";

const root = path.resolve(__dirname, "..");
const example = readFileSync(path.join(root, ".env.example"), "utf8");

// Remove this file's temp dirs after its tests (finding 71003-1).
const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function scratch(exampleText?: string) {
  const dir = mkdtempSync(path.join(tmpdir(), "lb70138-setup-"));
  made.push(dir);
  if (exampleText === undefined) copyFileSync(path.join(root, ".env.example"), path.join(dir, ".env.example"));
  else writeFileSync(path.join(dir, ".env.example"), exampleText);
  return dir;
}

function setup(dir: string) {
  const r = spawnSync(process.execPath, [path.join(root, "scripts", "setup.mjs")], {
    cwd: dir,
    encoding: "utf8",
    env: processEnv({ PATH: process.env.PATH!, HOME: dir }),
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

const value = (text: string, key: string) => text.match(new RegExp(`^${key}=(.*)$`, "m"))?.[1];
const envLocal = (dir: string) => readFileSync(path.join(dir, ".env.local"), "utf8");

// The second-run control reads the .env.local the first case writes, so the cases keep file order (70793-2).
describe("lane 70138: npm run setup fills OWNER_UID with AUTH_SECRET (70122-1)", { shuffle: false }, () => {
  const dir = scratch();

  it("the .env.local it writes lets the owner sign in: OWNER_UID is uid-shaped, AUTH_SECRET is 32 bytes", () => {
    expect(value(example, "OWNER_UID")).toBe("");
    const r = setup(dir);
    expect(r.status, r.out).toBe(0);
    const env = envLocal(dir);
    expect(value(env, "OWNER_UID")).toMatch(/^[a-z2-7]{12}$/);
    expect(Buffer.from(value(env, "AUTH_SECRET") ?? "", "base64").length).toBe(32);
  });

  it("71473 (70429-12): the closing message says to set SPOTIFY_OWNER_ID, and where the id is", () => {
    const fresh = scratch();
    const r = setup(fresh);
    expect(r.status, r.out).toBe(0);
    // setup cannot know the id, so it leaves the line blank; the message is what fills it.
    expect(value(envLocal(fresh), "SPOTIFY_OWNER_ID")).toBe("");
    expect(r.out).toContain("set SPOTIFY_OWNER_ID to\nyour Spotify user id");
    expect(r.out).toContain("https://open.spotify.com/user/<id>");
    expect(r.out).toContain("until it is set every sign-in is refused");
    expect(r.out).not.toMatch(/that's all you need/);
  });

  it("71473 (70429-12): .env.example says an empty store refuses sign-in, not that it lets the first login through", () => {
    expect(value(example, "SPOTIFY_OWNER_ID")).toBe("");
    expect(example).not.toMatch(/first login through/);
    expect(example).toContain("every sign-in is refused until SPOTIFY_OWNER_ID is set");
  });

  it("control: a second run leaves the file as it was", () => {
    const before = envLocal(dir);
    const r = setup(dir);
    expect(r.out).toContain(".env.local already exists");
    expect(envLocal(dir)).toBe(before);
  });

  it("control: an OWNER_UID already set in the copied file is kept", () => {
    const preset = scratch(example.replace(/^OWNER_UID=$/m, "OWNER_UID=prodvalue2345"));
    const r = setup(preset);
    expect(r.status, r.out).toBe(0);
    expect(value(envLocal(preset), "OWNER_UID")).toBe("prodvalue2345");
  });
});
