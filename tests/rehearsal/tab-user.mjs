#!/usr/bin/env node
// A tab left open on one account, in a browser since signed in to another (lane 0780, src/lib/tab-user.ts).
// A production build under the rehearsal's preload (two synthetic friends, stand-in Spotify, throwaway
// stores; docs/multi-user/REHEARSAL.md), one headless Chromium profile. Each case opens a page as FRIENDA,
// signs the same browser in as FRIENDB, then uses A's page. It passes when nothing is
// sent to Spotify with B's grant but reads, and none of those is of A's playlist, B stays signed in, and
// A's tab reloads as B with one line and no error toast: in place, or on Home from a page that is A's own. A's now-playing poll and sync are held back in the clicked cases, since either would
// reload the tab first, and so are Home's own reads (their reply can render the layout again as B, which
// reloads it too); the last four cases let one through or redraw the page in place.
//
//   npm run build && node tests/rehearsal/tab-user.mjs [--port 3160] [--only <ids>] [--repeat <n>] [--dir <dir>] [--project <built tree>]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { closeBrowser, launchBrowser, newProfile, signIn } from "./browser.mjs";
import { copy } from "./copy.mjs";
import { cleanupSecrets, look, makeSecrets, newUid, quiet, readCalls, REPO, runScript, sleep, startServer, stopServer, write } from "./lib.mjs";
import { PEOPLE } from "./personas.mjs";

const argv = process.argv.slice(2);
const opt = (k, d) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d);
const port = Number(opt("--port", 3160));
const project = path.resolve(opt("--project", REPO));
const only = opt("--only", null)?.split(",");
const repeat = Number(opt("--repeat", 1));
const dir = path.resolve(opt("--dir", path.join(os.tmpdir(), `lazyboy-tab-user-${Date.now()}`)));
mkdirSync(dir, { recursive: true });
const LINE = "This browser is signed in to another account now, so the page was reloaded.";

async function setup() {
  const secrets = makeSecrets(dir);
  const stores = path.join(dir, "P", "stores");
  mkdirSync(stores, { recursive: true });
  const { USER_SCHEMA_STATEMENTS, userMetaStatement } = await import("../../src/lib/user-schema.ts");
  const store = (file, uid) => {
    const meta = userMetaStatement(uid, randomBytes(16).toString("hex"));
    write(path.join(stores, file), [...USER_SCHEMA_STATEMENTS, { sql: meta.sql, args: meta.args }]);
  };
  store("lazyboy.db", secrets.OWNER_UID);
  write(path.join(stores, "telemetry.db"), []);
  const p2 = runScript(dir, stores, "scripts/phase2-app-db.mjs", ["--org", "rehearsal"], { OWNER_UID: secrets.OWNER_UID, SPOTIFY_OWNER_ID: secrets.SPOTIFY_OWNER_ID });
  if (p2.status !== 0) throw new Error(`phase2-app-db.mjs: ${p2.out}`);
  const uid = {};
  for (const tag of ["FRIENDA", "FRIENDB"]) {
    uid[tag] = newUid();
    store(`lb-u-${uid[tag]}.db`, uid[tag]);
    write(path.join(stores, `lb-u-${uid[tag]}.db`), PEOPLE[tag].playlists.map((p, i) => ({
      sql: "INSERT INTO playlists (id, name, owner_id, track_count, position) VALUES (?, ?, ?, ?, ?)",
      args: [p.id, p.name, PEOPLE[tag].spotifyId, p.tracks.length, i],
    })));
    write(path.join(stores, "lazyboy-app.db"), [{
      sql: "INSERT INTO users (uid, account_id, spotify_id, db_name, status, status_at, is_admin, session_epoch, invited_at) VALUES (?, ?, ?, ?, 'active', 0, 0, 0, 0)",
      args: [uid[tag], PEOPLE[tag].accountId, PEOPLE[tag].spotifyId, `lb-u-${uid[tag]}`],
    }]);
  }
  const env = {};
  for (const k of ["AUTH_SECRET", "CRON_SECRET", "CRON_SECRET_EXT", "TOKEN_KEYS", "SPOTIFY_CLIENT_ID", "SPOTIFY_CLIENT_SECRET", "SPOTIFY_OWNER_ID", "OWNER_UID"]) env[k] = secrets[k];
  const srv = await startServer({ dir, name: "P", port, stores, project, env: { ...env, VERCEL_ENV: "production", SIGNUPS: "invite" } });
  return { secrets, srv, stores, uid };
}

const mainEl = (page) => page.locator("[data-lb-page]");
const openPlaylist = (page) => page.goto(`/playlists/${PEOPLE.FRIENDA.playlists[0].id}`);
const firstRow = (page) => mainEl(page).getByText("FRIENDA-only-song-1", { exact: true }).first();
const dock = (page, name) => page.getByRole("button", { name, exact: true }).first();

/** Home's reads (history-actions.ts), by the ids this build gave them. */
const READS = new Set(
  Object.entries(JSON.parse(readFileSync(path.join(project, ".next/server/server-reference-manifest.json"), "utf8")).node)
    .filter(([, a]) => a.filename.endsWith("/history-actions.ts"))
    .map(([id]) => id),
);
if (!READS.size) throw new Error("no history-actions in the build's manifest");

/** The person comes back to the tab. */
const back = (p) => p.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));

/** who: A, when not FRIENDA. open: A's page. to: where the tab lands, when not where it was. act: what the person does in it, once the browser is B's. */
const CASES = [
  { id: "log-out", open: (p) => p.goto("/home"), act: async (p) => {
    await p.getByRole("button", { name: copy("SH3") }).click();
    await p.getByText(copy("SH4"), { exact: true }).click();
  } },
  { id: "save-queue", open: (p) => p.goto("/home"), act: async (p) => {
    await dock(p, copy("HM5")).click();
    await p.locator(".dock-pop").getByRole("button", { name: copy("HM5") }).click();
  } },
  { id: "clean", open: (p) => p.goto("/home"), act: (p) => pick(p, copy("HM3"), [1]) },
  { id: "merge", open: (p) => p.goto("/home"), act: (p) => pick(p, copy("HM7"), [1, 2]) },
  { id: "play-row", open: openPlaylist, act: (p) => firstRow(p).dblclick() },
  { id: "add-to-queue", open: openPlaylist, act: async (p) => {
    await firstRow(p).click({ button: "right" });
    await p.getByText(copy("SH27"), { exact: true }).click();
  } },
  { id: "save-to-liked", open: openPlaylist, act: async (p) => {
    await firstRow(p).click({ button: "right" });
    await p.getByText(copy("SH33"), { exact: true }).click();
  } },
  { id: "disconnect", open: (p) => p.goto("/disconnect"), act: async (p) => {
    await p.fill('input[name="confirm"]', "disconnect");
    await p.getByRole("button", { name: copy("AC19") }).click();
  } },
  { id: "sync-on-return", open: (p) => p.goto("/home"), let: "/api/sync", act: back },
  { id: "now-playing-poll", open: (p) => p.goto("/home"), let: "/api/now-playing", act: back },
  // Rem's page, which answers anyone else the bare 404: the line is on Home.
  { id: "admin-page", who: "ADMIN", open: (p) => p.goto("/admin/requests"), to: "/home", let: "/api/now-playing", act: back },
  // The layout rendered again as B in A's open page, as the end of a library scan does. The tab reloads when
  // that render lands. In some runs React holds it until the next press, so the person then goes for Log out:
  // either the press reloads the tab before the menu opens, or Log out is refused.
  { id: "redrawn-in-place", open: (p) => p.goto("/home"), act: async (p) => {
    await p.evaluate(() => window.next.router.refresh());
    const reloaded = await p.waitForFunction(() => window.__sameDocument === undefined, null, { timeout: 4_000 }).then(() => true, () => false);
    console.log(`redrawn-in-place: ${reloaded ? "the redraw reloaded the tab" : "no redraw landed; going for Log out"}`);
    if (reloaded) return;
    await p.getByRole("button", { name: copy("SH3") }).click();
    await p.getByText(copy("SH4"), { exact: true }).click({ timeout: 3_000 }).catch(() => {});
  } },
];

async function pick(page, label, which) {
  await dock(page, label).click();
  const sheet = page.getByRole("dialog", { name: label });
  await sheet.waitFor();
  for (const n of which) await sheet.getByText(`FRIENDA-only-playlist-${n}`).first().click();
  await sheet.locator("button").last().click();
}

async function hydratedApp(page) {
  await page.waitForFunction(() => {
    const a = document.querySelector('header nav a[href="/friends"]');
    return !!a && Object.keys(a).some((k) => k.startsWith("__reactProps"));
  }, null, { timeout: 60_000 });
  await sleep(300);
}

// A server left on the port would answer in place of this run's, with other keys and stores.
if (await fetch(`http://127.0.0.1:${port}/api/build`).catch(() => null)) throw new Error(`port ${port} is taken; pass --port`);
// The browser first: when it cannot start, no server is left behind.
const browser = await launchBrowser();
const { secrets, srv, stores, uid } = await setup().catch(async (e) => {
  await closeBrowser(browser);
  throw e;
});
const results = [];
const appRow = (tag) => look(path.join(stores, "lazyboy-app.db"), "SELECT u.status, u.session_epoch, (SELECT count(*) FROM user_tokens t WHERE t.uid = u.uid) AS tokens FROM users u WHERE u.uid = ?", uid[tag])[0];
try {
  const bProfile = await newProfile(browser, srv);
  await signIn(bProfile, "FRIENDB");
  const bCookie = (await bProfile.ctx.cookies()).find((c) => c.name === "authjs.session-token");
  for (const c of CASES.flatMap((c) => Array(repeat).fill(c))) {
    if (only && !only.includes(c.id)) continue;
    const t0 = Date.now();
    const profile = await newProfile(browser, srv);
    const why = [];
    let page;
    try {
      page = await signIn(profile, c.who ?? "FRIENDA");
      const toasts = [];
      await page.exposeFunction("__toast", (t) => void toasts.push(t));
      await page.addInitScript(() => {
        const seen = new Set();
        const look = () => document.querySelectorAll("[data-sonner-toast]").forEach((e) => {
          const t = `${e.getAttribute("data-type")}: ${e.textContent}`;
          if (seen.has(t)) return;
          seen.add(t);
          window.__toast(t);
        });
        new MutationObserver(look).observe(document, { subtree: true, childList: true, characterData: true });
      });
      let held = false;
      await page.route(/\/api\/(now-playing|sync)/, (r) => (held && new URL(r.request().url()).pathname !== c.let ? r.abort() : r.fallback()));
      await page.route("**/*", (r) => (held && READS.has(r.request().headers()["next-action"]) ? r.abort() : r.fallback()));
      await c.open(page);
      await hydratedApp(page);
      await page.waitForLoadState("networkidle");
      await page.evaluate(() => (window.__sameDocument = true));
      const opened = new URL(page.url()).pathname;
      held = true;
      // B's sign-in replaces the browser's session cookie. In one step, from a sign-in made in a profile of
      // its own: a request of A's tab between the two would find nobody signed in and go to /login.
      await profile.ctx.addCookies([bCookie]);
      await quiet(srv, 300);
      const before = appRow("FRIENDB");
      const from = readCalls(dir, "P").length;
      await c.act(page);
      await page.waitForFunction(() => window.__sameDocument === undefined, null, { timeout: 20_000 }).catch(() => why.push("the tab never reloaded"));
      held = false;
      await page.waitForLoadState("load");
      await sleep(1500);
      await page.screenshot({ path: path.join(dir, `${c.id}.png`) });
      await quiet(srv, 300);
      const wrote = readCalls(dir, "P").slice(from).filter((x) => x.host === "api.spotify.com" && x.method !== "GET");
      if (wrote.length) why.push(`sent to Spotify: ${JSON.stringify(wrote.slice(0, 3))}`);
      const readA = readCalls(dir, "P").slice(from).filter((x) => x.owner === "FRIENDB" && x.path.startsWith("/playlists/FRIENDAx"));
      if (readA.length) why.push(`A's playlist read with B's access: ${JSON.stringify(readA.slice(0, 3))}`);
      const to = c.to ?? (c.open === openPlaylist ? "/home" : opened);
      if (new URL(page.url()).pathname !== to) why.push(`landed on ${page.url()}, not ${to}`);
      if (JSON.stringify(appRow("FRIENDB")) !== JSON.stringify(before)) why.push(`B's account row moved: ${JSON.stringify(before)} -> ${JSON.stringify(appRow("FRIENDB"))}`);
      const text = await page.content();
      if (!text.includes(uid.FRIENDB) || text.includes(uid.FRIENDA)) why.push("the reloaded page is not B's");
      if (toasts.some((t) => t.startsWith("error"))) why.push("an error toast");
      const lines = toasts.filter((t) => t.includes(LINE)).length;
      if (lines !== 1) why.push(`the line was shown ${lines} times`);
      results.push({ id: c.id, ok: why.length === 0, why, toasts, url: page.url(), ms: Date.now() - t0 });
    } catch (e) {
      await page?.screenshot({ path: path.join(dir, `${c.id}-threw.png`) }).catch(() => {});
      results.push({ id: c.id, ok: false, why: [...why, String(e?.stack ?? e).slice(0, 600)], ms: Date.now() - t0 });
    }
    console.log(JSON.stringify(results.at(-1)));
    await profile.ctx.close();
  }
  // The control: with nobody else signed in, Log out still logs its own person out.
  if (!only || only.includes("own-log-out")) {
    const why = [];
    const profile = await newProfile(browser, srv);
    const page = await signIn(profile, "FRIENDA");
    await page.goto("/home");
    await hydratedApp(page);
    const before = appRow("FRIENDA");
    await CASES[0].act(page);
    await page.waitForURL("**/signed-out", { timeout: 20_000 }).catch(() => why.push(`landed on ${page.url()}`));
    await page.screenshot({ path: path.join(dir, "own-log-out.png") });
    const after = appRow("FRIENDA");
    if (after.session_epoch === before.session_epoch) why.push("no session was ended");
    results.push({ id: "own-log-out", ok: why.length === 0, why, url: page.url() });
    console.log(JSON.stringify(results.at(-1)));
    await profile.ctx.close();
  }
} finally {
  await closeBrowser(browser);
  await stopServer(srv);
  cleanupSecrets(secrets);
  writeFileSync(path.join(dir, "results.json"), JSON.stringify(results, null, 2));
}
const bad = results.filter((r) => !r.ok);
console.log(`${results.length - bad.length} of ${results.length} cases passed; ${dir}`);
process.exit(bad.length ? 1 : 0);
