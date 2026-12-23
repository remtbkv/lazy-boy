// Lane 71796 (lane 71780's section 7, L6 and A7): login-on-mac.mjs saves Rem's dashboard session
// and the user agent at mode 600 and moves them to the Zenbook, then lists once; the driver opens
// its browser with that saved user agent, so the session keeps one browser identity. Fakes only:
// no browser starts and nothing is copied anywhere.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const DIR = path.resolve(__dirname, "../ops/zenbook-approver");
/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "lb-71796-ua-"));
  dirs.push(d);
  return d;
};
const mode = (f: string) => (fs.statSync(f).mode & 0o777).toString(8);

describe("login-on-mac.mjs", () => {
  it("saves the session and the user agent at mode 600 in a 700 folder", async () => {
    const { saveSession } = await import(/* @vite-ignore */ path.join(DIR, "login-on-mac.mjs"));
    const d = path.join(tmp(), "session");
    const files = await saveSession({ storageState: async () => ({ cookies: [{ name: "sp_dc" }] }) }, { evaluate: async () => "UA/1.0 test" }, d);
    expect(mode(d)).toBe("700");
    expect(mode(files.state)).toBe("600");
    expect(mode(files.ua)).toBe("600");
    expect(JSON.parse(fs.readFileSync(files.state, "utf8")).cookies[0].name).toBe("sp_dc");
    expect(fs.readFileSync(files.ua, "utf8").trim()).toBe("UA/1.0 test");
  });

  it("copies both to the Zenbook, sets mode 600 there, then lists once; waits only for the users tab", async () => {
    const { copyCommands, onUsersTab } = await import(/* @vite-ignore */ path.join(DIR, "login-on-mac.mjs"));
    const cmds = copyCommands({ state: "/x/spotify-state.json", ua: "/x/spotify-ua.txt" });
    expect(cmds.map((c: string[]) => c.join(" "))).toEqual([
      "scp -q /x/spotify-state.json /x/spotify-ua.txt ubuntu:lazyboy-approver/",
      "ssh ubuntu chmod 600 ~/lazyboy-approver/spotify-state.json ~/lazyboy-approver/spotify-ua.txt",
      "ssh ubuntu node ~/lazyboy-approver/app/approver.mjs --list",
    ]);
    const want = "https://developer.spotify.com/dashboard/abc/users";
    expect(onUsersTab("https://developer.spotify.com/dashboard/abc/users", want)).toBe(true);
    expect(onUsersTab("https://accounts.spotify.com/en/login?continue=x", want)).toBe(false);
    expect(onUsersTab("https://developer.spotify.com/dashboard/abc/settings", want)).toBe(false);
  });
});

describe("spotify-allowlist.mjs, the saved user agent (A7)", () => {
  async function contextOptions(withUa: boolean): Promise<Any> {
    const { openAllowlist } = await import(/* @vite-ignore */ path.join(DIR, "spotify-allowlist.mjs"));
    const d = tmp();
    const statePath = path.join(d, "spotify-state.json");
    fs.writeFileSync(statePath, "{}");
    if (withUa) fs.writeFileSync(path.join(d, "spotify-ua.txt"), "UA/2.0 rem\n");
    let seen: Any = null;
    // A fake chromium whose page is a login page: the driver records the context it asked for, then
    // stops with BlockedError, as it does on any page that is not the tab.
    const page = { goto: async () => null, url: () => "https://accounts.spotify.com/login", title: async () => "Login" };
    const chromium = {
      launch: async () => ({
        newContext: async (o: Any) => {
          seen = o;
          return { setDefaultTimeout: () => {}, newPage: async () => page };
        },
        close: async () => {},
      }),
    };
    await expect(openAllowlist({ url: "https://developer.spotify.com/dashboard/abc/users", statePath, chromium })).rejects.toMatchObject({ name: "BlockedError" });
    return seen;
  }

  it("opens the context with the user agent saved beside the state", async () => {
    expect((await contextOptions(true)).userAgent).toBe("UA/2.0 rem");
  });

  it("without the file, Playwright's own user agent", async () => {
    expect("userAgent" in (await contextOptions(false))).toBe(false);
  });
});
