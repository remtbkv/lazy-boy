// The Spotify dashboard's User Management list, driven for the Zenbook's approver (lane 71775's half
// of the approver interface, Dec 19, 2026). A Personal-mode Spotify app lets in at most five users
// besides its owner, each by full name and the exact e-mail of their Spotify account; anyone else
// can authorize but every Web API call answers 403. The approver adds a friend here once Rem has
// answered "ok", and removes one who left.
//
//   list()               -> [{ name, email }]       the users on the list now
//   add({ name, email })  -> { added: boolean }      false when the address is already listed
//   remove({ email })     -> { removed: boolean }    false when it was not listed
//
// Each call opens Playwright's own headless chromium (never a headed window, never Google Chrome;
// no `channel`) on the saved Spotify login, `~/lazyboy-approver/spotify-state.json` (Playwright
// `storageState`), and checks it is on the app's User Management tab before it touches anything:
// any other page (a login, a captcha, a verification step, another tab, an error) throws
// BlockedError naming the page, and an add while five users are listed throws FullError without
// sending it. After a call that reached the tab, the refreshed cookies are written back to the
// state file (through a temporary file and a rename), so the login lasts as long as Spotify keeps
// it; a blocked call writes nothing, so a login page never replaces a good state.
//
// Where the tab is: SPOTIFY_DASHBOARD_URL, or https://developer.spotify.com/dashboard/<SPOTIFY_CLIENT_ID>/users,
// from the environment or ~/lazyboy-approver/env.
//
// Node 20, ES modules, no build step; `playwright` comes from this directory's package.json.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// The dashboard's markup. TODO(lane 71775, Dec 19): the chat's notes from its logged-in look at the
// dashboard (/Users/remtbkv/.claude/broke/scratch/backfill/lazyboy_final_1218/allowlist_test.md) did
// not exist when this was written, so every selector and the URL path below is a reasoned guess,
// not a reading of the page. Check each against the real tab (one `list()` with the state file) and
// fix it here before the approver's timer is enabled. The tests run against a fake page built to
// these same selectors, so they pin the driver's logic, not Spotify's markup.
export const SELECTORS = {
  /** TODO: the User Management tab's own path, `/dashboard/<client id>/users`. */
  tabPath: /\/dashboard\/[^/]+\/users\/?$/,
  /** TODO: present only on the User Management tab, once it has rendered. */
  tabMarker: 'h2:has-text("User Management")',
  /** TODO: the add form. */
  nameInput: 'input[name="name"]',
  emailInput: 'input[name="email"]',
  addButton: 'button:has-text("Add user")',
  /** TODO: one row per listed user, name and e-mail in cells. Check too that the list leaves out the
   *  owner's own account: if it shows Rem's row, the five-listed check in add() is one short. */
  userRow: '[data-testid="user-row"]',
  rowName: '[data-testid="user-name"]',
  rowEmail: '[data-testid="user-email"]',
  /** TODO: the row's remove control, and the confirmation it opens (if any). */
  rowRemove: 'button:has-text("Remove")',
  confirmRemove: '[role="dialog"] button:has-text("Remove")',
  /** TODO: the message the form shows when Spotify refuses an add. */
  formError: '[role="alert"]',
};

/** Spotify's cap: five users besides the owner (User Management page, read Dec 19, 2026). */
export const MAX_USERS = 5;
/** Beside the state file: the user agent of the browser the login was saved from (lane 71796). */
export const UA_FILE = "spotify-ua.txt";

export class BlockedError extends Error {
  constructor(page) {
    super(`blocked: not the app's User Management tab (${page})`);
    this.name = "BlockedError";
    this.page = page;
  }
}

export class FullError extends Error {
  constructor(count, detail = "") {
    super(`full: ${count} of ${MAX_USERS} users already listed${detail ? ` (${detail})` : ""}`);
    this.name = "FullError";
    this.count = count;
  }
}

const HOME = path.join(os.homedir(), "lazyboy-approver");

/** KEY=value lines of ~/lazyboy-approver/env (quotes stripped); {} when the file is absent. */
export function readEnvFile(file = path.join(HOME, "env")) {
  if (!existsSync(file)) return {};
  const out = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  return out;
}

export function dashboardUrl(env = { ...readEnvFile(), ...process.env }) {
  if (env.SPOTIFY_DASHBOARD_URL) return env.SPOTIFY_DASHBOARD_URL;
  if (env.SPOTIFY_CLIENT_ID) return `https://developer.spotify.com/dashboard/${encodeURIComponent(env.SPOTIFY_CLIENT_ID)}/users`;
  throw new Error("spotify-allowlist: set SPOTIFY_DASHBOARD_URL or SPOTIFY_CLIENT_ID (environment or ~/lazyboy-approver/env)");
}

const norm = (email) => String(email ?? "").trim().toLowerCase();

/** Printable and short, for an error message that names a page. */
const shown = (s, n = 120) => String(s ?? "").replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, n);

/**
 * A session on the User Management tab: `list`, `add`, `remove`, `close`. The module functions
 * below open one per call; the approver may hold one across a pass.
 *   opts.url        the tab's URL (default: dashboardUrl())
 *   opts.statePath  the storageState file (default: ~/lazyboy-approver/spotify-state.json)
 *   opts.uaPath     the saved user agent (default: spotify-ua.txt beside the state file; lane 71796)
 *   opts.chromium   Playwright's chromium (default: import("playwright")); tests pass the same
 *   opts.timeoutMs  per wait (default 20 s)
 *   opts.saveState  write refreshed cookies back after a good call (default true)
 */
export async function openAllowlist(opts = {}) {
  const statePath = opts.statePath ?? path.join(HOME, "spotify-state.json");
  if (!existsSync(statePath)) throw new BlockedError(`no saved Spotify login at ${statePath}`);
  const url = opts.url ?? dashboardUrl();
  const timeout = opts.timeoutMs ?? 20_000;
  const chromium = opts.chromium ?? (await import("playwright")).chromium;
  // Headless always, Playwright's own build: no option here can open a window or Google Chrome.
  const browser = await chromium.launch({ headless: true });
  let reached = false;
  try {
    // Lane 71796 (A7): the user agent of the browser Rem signed in with (login-on-mac.mjs saves it
    // beside the state), so the session does not change browsers between his sign-in and the robot.
    const uaPath = opts.uaPath ?? path.join(path.dirname(statePath), UA_FILE);
    const userAgent = existsSync(uaPath) ? readFileSync(uaPath, "utf8").trim() : "";
    const context = await browser.newContext({ storageState: statePath, ...(userAgent ? { userAgent } : {}) });
    context.setDefaultTimeout(timeout);
    const page = await context.newPage();

    const describe = async () => {
      let title = "";
      try {
        title = await page.title();
      } catch {
        // a page mid-navigation has no title to read
      }
      let where = page.url();
      try {
        const u = new URL(where);
        where = `${u.host}${u.pathname}`;
      } catch {
        // about:blank and the like stay as they are
      }
      return shown(`${title ? `${title} at ` : ""}${where}`);
    };

    /** On the tab, rendered; BlockedError naming the page otherwise. `reached` follows the last
     *  check, so a session that met a login page part-way never saves its cookies. */
    const onTab = async () => {
      reached = false;
      const want = new URL(url);
      const at = new URL(page.url());
      if (at.origin !== want.origin || !SELECTORS.tabPath.test(at.pathname)) throw new BlockedError(await describe());
      try {
        await page.locator(SELECTORS.tabMarker).first().waitFor({ state: "visible", timeout });
      } catch {
        throw new BlockedError(await describe());
      }
      reached = true;
    };

    const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout });
    if (response && response.status() >= 400) throw new BlockedError(`${await describe()}, HTTP ${response.status()}`);
    await onTab();

    const readRows = async () => {
      const rows = page.locator(SELECTORS.userRow);
      const n = await rows.count();
      const out = [];
      for (let i = 0; i < n; i++) {
        const row = rows.nth(i);
        out.push({
          name: shown(await row.locator(SELECTORS.rowName).first().innerText(), 200),
          email: norm(await row.locator(SELECTORS.rowEmail).first().innerText()),
        });
      }
      return out;
    };
    // The whole cell, case-insensitive: "jo@x.test" must not match "bojo@x.test".
    const exactly = (email) => new RegExp(`^\\s*${email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i");
    const rowFor = (email) =>
      page.locator(SELECTORS.userRow).filter({ has: page.locator(SELECTORS.rowEmail, { hasText: exactly(email) }) });

    const session = {
      async list() {
        await onTab();
        return readRows();
      },

      async add({ name, email }) {
        const want = norm(email);
        if (!want || !/^[^\s@]+@[^\s@]+$/.test(want)) throw new Error("add: not an e-mail address");
        const full = shown(name, 200);
        if (!full) throw new Error("add: a full name is required");
        await onTab();
        const rows = await readRows();
        if (rows.some((r) => r.email === want)) return { added: false };
        if (rows.length >= MAX_USERS) throw new FullError(rows.length);
        await page.locator(SELECTORS.nameInput).first().fill(full);
        await page.locator(SELECTORS.emailInput).first().fill(want);
        await page.locator(SELECTORS.addButton).first().click();
        // The row appearing is the confirmation; a refusal shows the form's error instead.
        const listed = rowFor(want).first();
        const refused = page.locator(SELECTORS.formError).first();
        // Each wait swallows its own timeout, so the one that loses the race never rejects unheard.
        await Promise.race([
          listed.waitFor({ state: "visible", timeout }).catch(() => {}),
          refused.waitFor({ state: "visible", timeout }).catch(() => {}),
        ]);
        if (await listed.isVisible()) return { added: true };
        if (await refused.isVisible()) {
          const text = shown(await refused.innerText());
          if (/maximum|limit|full|no more/i.test(text)) throw new FullError(rows.length, text);
          throw new Error(`add refused by the dashboard: ${text}`);
        }
        await onTab(); // a redirect mid-add (a login, a captcha) is a block
        throw new Error(`add: ${want} did not appear on the list within ${timeout} ms`);
      },

      async remove({ email }) {
        const want = norm(email);
        if (!want) throw new Error("remove: no e-mail address");
        await onTab();
        const row = rowFor(want).first();
        if ((await rowFor(want).count()) === 0) return { removed: false };
        await row.locator(SELECTORS.rowRemove).first().click();
        const confirm = page.locator(SELECTORS.confirmRemove).first();
        try {
          await confirm.waitFor({ state: "visible", timeout: Math.min(timeout, 3_000) });
          await confirm.click();
        } catch {
          // no confirmation step: the click removed it
        }
        try {
          await rowFor(want).first().waitFor({ state: "detached", timeout });
        } catch {
          await onTab();
          throw new Error(`remove: ${want} is still listed after ${timeout} ms`);
        }
        return { removed: true };
      },

      async close() {
        try {
          if (reached && opts.saveState !== false) {
            const tmp = `${statePath}.tmp-${process.pid}`;
            writeFileSync(tmp, JSON.stringify(await context.storageState()), { mode: 0o600 });
            renameSync(tmp, statePath);
          }
        } finally {
          await browser.close();
        }
      },
    };
    return session;
  } catch (e) {
    await browser.close();
    throw e;
  }
}

async function once(opts, run) {
  const s = await openAllowlist(opts);
  try {
    return await run(s);
  } finally {
    await s.close();
  }
}

export const list = (opts) => once(opts, (s) => s.list());
export const add = ({ name, email }, opts) => once(opts, (s) => s.add({ name, email }));
export const remove = ({ email }, opts) => once(opts, (s) => s.remove({ email }));
