#!/usr/bin/env node
// Rem's one step to give the Zenbook's robot a Spotify dashboard login (lane 71796, lane 71780's
// section 7, L6). Run by Rem on the Mac, never by an agent (it signs in as Rem):
//
//   cd ops/zenbook-approver && npm ci && npx playwright install chromium
//   SPOTIFY_DASHBOARD_URL=https://developer.spotify.com/dashboard/<client id>/users node login-on-mac.mjs
//
// It opens Playwright's own Chromium (Chrome for Testing, a window; never Google Chrome.app) on the
// dashboard. Rem signs in by hand. Once the window is on the User Management tab, it saves the
// session (Playwright storageState) and the browser's user agent at mode 600 in a fresh private
// folder, copies both to the Zenbook's ~/lazyboy-approver/ at mode 600, deletes the local copies,
// and runs `approver.mjs --list` there once, which must print Rem's current list. Then Rem runs
// `approver.mjs --verified` on the Zenbook to let the robot add. Rem's password never leaves this
// window, and the Zenbook never sees a login page.
//
// ZENBOOK (default `ubuntu`, the ssh host) and WAIT_MIN (default 10) change the target and the wait.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const STATE_FILE = "spotify-state.json";
export const UA_FILE = "spotify-ua.txt";
export const TAB_PATH = /^\/dashboard\/[^/]+\/users\/?$/;

/** Whether `url` is the User Management tab of the dashboard at `want`. */
export function onUsersTab(url, want) {
  try {
    const a = new URL(url);
    return a.origin === new URL(want).origin && TAB_PATH.test(a.pathname);
  } catch {
    return false;
  }
}

/** Writes the session and the user agent at mode 600 into `dir` (made 700); returns both paths. */
export async function saveSession(context, page, dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const state = path.join(dir, STATE_FILE);
  const ua = path.join(dir, UA_FILE);
  fs.writeFileSync(state, JSON.stringify(await context.storageState()), { mode: 0o600 });
  fs.writeFileSync(ua, `${await page.evaluate(() => navigator.userAgent)}\n`, { mode: 0o600 });
  return { state, ua };
}

/** The commands that move both files to the Zenbook at mode 600 and list once. */
export function copyCommands(files, host = "ubuntu") {
  return [
    ["scp", "-q", files.state, files.ua, `${host}:lazyboy-approver/`],
    ["ssh", host, `chmod 600 ~/lazyboy-approver/${STATE_FILE} ~/lazyboy-approver/${UA_FILE}`],
    ["ssh", host, "node ~/lazyboy-approver/app/approver.mjs --list"],
  ];
}

async function main() {
  const url = process.env.SPOTIFY_DASHBOARD_URL;
  if (!url) {
    console.error("set SPOTIFY_DASHBOARD_URL to the app's User Management tab");
    return 2;
  }
  const host = process.env.ZENBOOK || "ubuntu";
  const waitMs = (Number(process.env.WAIT_MIN) || 10) * 60_000;
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: false });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lazyboy-login-"));
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(url);
    console.log("Sign in to Spotify in the window; it continues once the User Management tab shows.");
    const until = Date.now() + waitMs;
    while (!onUsersTab(page.url(), url)) {
      if (Date.now() > until) {
        console.error("not on the User Management tab in time; nothing saved");
        return 1;
      }
      await page.waitForTimeout(1_000);
    }
    await page.waitForTimeout(2_000);
    const files = await saveSession(context, page, dir);
    for (const cmd of copyCommands(files, host)) {
      const r = spawnSync(cmd[0], cmd.slice(1), { stdio: "inherit" });
      if (r.status !== 0) {
        console.error(`${cmd[0]} failed (exit ${r.status}); stopped`);
        return 1;
      }
    }
    console.log(`If that is your list, run: ssh ${host} node ~/lazyboy-approver/app/approver.mjs --verified`);
    return 0;
  } finally {
    await browser.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => {
    process.exitCode = code;
  });
}
