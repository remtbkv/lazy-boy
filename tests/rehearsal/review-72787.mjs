// Review 72787: ways an A tab can act as B, or show A's data under B's uid, that tab-user.mjs does not walk.
// Same harness, two synthetic friends, stand-in Spotify, throwaway stores. Cases run three at a time, one profile each.
// Lane 72789 added the Back cases and the verdicts (`bad`, at the end): a case fails when it threw, when B's
// player or library was written to, or when A's playlist was read with B's access from A's tab.
//   node tests/rehearsal/review-72787.mjs --port N --dir D --project <built tree>
import { mkdirSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import http from "node:http";
import path from "node:path";
import { newProfile, signIn } from "./browser.mjs";
import { copy } from "./copy.mjs";
import { cleanupSecrets, look, makeSecrets, newUid, readCalls, REPO, runScript, sleep, startServer, stopServer, write } from "./lib.mjs";
import { PEOPLE } from "./personas.mjs";
const argv = process.argv.slice(2);
const opt = (k, d) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d);
const port = Number(opt("--port", 3190));
const project = path.resolve(opt("--project", REPO));
const only = opt("--only", null)?.split(",");
const dir = path.resolve(opt("--dir"));
mkdirSync(dir, { recursive: true });
const { chromium } = createRequire(import.meta.url)("/Users/remtbkv/projects/handy/node_modules/playwright");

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
if (p2.status !== 0) throw new Error(p2.out);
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

const main = (p) => p.locator("[data-lb-page]");
const calls = () => readCalls(dir, "P").filter((x) => x.host === "api.spotify.com");
const nameOf = (u) => (u === uid.FRIENDA ? "A" : u === uid.FRIENDB ? "B" : u ? "?" : null);
async function hydrated(p) {
  await p.waitForFunction(() => {
    const a = document.querySelector('header nav a[href="/friends"]');
    return !!a && Object.keys(a).some((k) => k.startsWith("__reactProps"));
  }, null, { timeout: 60_000 });
  await p.waitForLoadState("networkidle").catch(() => {});
}
/** Whose uid the page's own Log out form would post (null before the fix: there is no field). */
async function pageUid(p) {
  await p.getByRole("button", { name: copy("SH3") }).click();
  const v = await p.locator('form input[name="uid"]').first().getAttribute("value", { timeout: 3000 }).catch(() => null);
  await p.keyboard.press("Escape");
  return nameOf(v);
}
const tab = (p, href) => p.locator(`header nav a[href="${href}"]`).click();
const soft = (p, href) => p.evaluate((h) => window.next.router.push(h), href);

/** A's playlist, its rows drawn, in a document marked as A's. */
async function openA(page) {
  await page.goto(`/playlists/${PEOPLE.FRIENDA.playlists[0].id}`);
  await hydrated(page);
  await aRow(page).waitFor();
  await page.evaluate(() => {
    window.__doc = 1;
    addEventListener("pageshow", (e) => sessionStorage.setItem("restored", String(e.persisted))); // outlives a reload
  });
}
const aRow = (page) => main(page).getByText("FRIENDA-only-song-1", { exact: true }).first();
async function documentBack(profile, page) {
  await openA(page);
  await profile.ctx.unrouteAll(); // Chromium keeps no page whose requests are intercepted
  await profile.ctx.addCookies([bCookie]);
  await page.goto("/home"); // B's Home
  await hydrated(page);
  return backAndPlay(page, "**/playlists/*");
}
/** Back, then play a row of A's if one shows: whose page it is, and what went to Spotify as B. */
async function backAndPlay(page, url, steps = 1) {
  const from = calls().length;
  await page.evaluate((n) => history.go(-n), steps).catch(() => {});
  await page.waitForURL(url, { timeout: 5000 }).catch(() => {});
  const shown = await aRow(page).waitFor({ timeout: 5000 }).then(() => true, () => false);
  const r = {
    at: new URL(page.url()).pathname.replace(/[^/]*x[^/]*$/, "[id]"),
    asDocument: await page.evaluate(() => (window.__doc === 1 ? "A's" : "a new one")).catch(() => null),
    restoredByBrowser: await page.evaluate(() => sessionStorage.getItem("restored") === "true").catch(() => null),
    notRestored: await page.evaluate(() => performance.getEntriesByType("navigation")[0]?.notRestoredReasons?.reasons?.map((x) => x.reason)).catch(() => null),
    aRowsShown: shown,
  };
  if (shown) await aRow(page).dblclick({ timeout: 3000 }).catch((e) => (r.dbl = String(e).slice(0, 120)));
  await sleep(2500);
  r.writesAsB = calls().slice(from).filter((c) => c.owner === "FRIENDB" && c.method !== "GET").map((c) => `${c.method} ${c.path}`);
  r.endsAt = new URL(page.url()).pathname.replace(/[^/]*x[^/]*$/, "[id]");
  r.endsAsDocument = await page.evaluate(() => (window.__doc === 1 ? "A's" : "a new one")).catch(() => null);
  return r;
}
let bCookie;

/** A forward proxy to the loopback server whose answers may be kept: no `no-store`. A's polls are refused, so
 *  that none reloads the tab before the person presses. Chrome for Testing keeps pages; the headless shell
 *  never does (REHEARSAL_CHROMIUM). */
const keeper = http.createServer((q, a) => {
  const u = new URL(q.url);
  if (u.hostname !== "127.0.0.1" || Number(u.port) !== port) return void a.writeHead(502).end();
  if (/^\/api\/(now-playing|sync)$/.test(u.pathname)) return void a.writeHead(503).end();
  const up = http.request({ host: "127.0.0.1", port, path: u.pathname + u.search, method: q.method, headers: q.headers }, (res) => {
    a.writeHead(res.statusCode, { ...res.headers, ...(res.headers["cache-control"] ? { "cache-control": "private, max-age=0" } : {}) });
    res.pipe(a);
  });
  up.on("error", () => a.destroy());
  q.pipe(up);
});
await new Promise((ok) => keeper.listen(0, "127.0.0.1", ok));
const KEPT = { proxy: { server: `http://127.0.0.1:${keeper.address().port}`, bypass: "<-loopback>" } };

const server = await chromium.launchServer({ headless: true, ignoreDefaultArgs: ["--disable-back-forward-cache"], ...(process.env.REHEARSAL_CHROMIUM ? { executablePath: process.env.REHEARSAL_CHROMIUM } : {}) });
const browser = await chromium.connect(server.wsEndpoint());
const b = { browser };
let srv;
const out = {};
try {
  srv = await startServer({ dir, name: "P", port, stores, project, env: { ...env, VERCEL_ENV: "production", SIGNUPS: "invite" } });
  const bp = await newProfile(b, srv);
  await signIn(bp, "FRIENDB");
  bCookie = (await bp.ctx.cookies()).find((c) => c.name === "authjs.session-token");

  const CASES = {
    // A's tab leaves the app shell without a reload (Friends' Privacy link, then the legal page's Sign in link).
    async "soft-exit"(profile, page) {
      await page.goto("/playlists");
      await hydrated(page);
      await main(page).locator(`a[href="/playlists/${PEOPLE.FRIENDA.playlists[0].id}"]`).first().click();
      await main(page).getByText("FRIENDA-only-song-1", { exact: true }).first().waitFor();
      await page.waitForLoadState("networkidle").catch(() => {});
      await page.evaluate(() => (window.__doc = 1));
      await tab(page, "/friends");
      await page.waitForURL("**/friends");
      const link = main(page).locator('a[href="/privacy"]').first();
      const real = await link.isVisible().catch(() => false);
      if (real) await link.click(); else await soft(page, "/privacy");
      await page.waitForURL("**/privacy");
      await profile.ctx.addCookies([bCookie]); // B signs in in another tab
      const from = calls().length;
      await page.getByRole("link", { name: copy("LG57") }).click();
      await page.waitForURL("**/home");
      const r = { privacyLinkOnFriends: real, sameDocument: await page.evaluate(() => window.__doc === 1) };
      await tab(page, "/playlists");
      await page.waitForURL("**/playlists");
      await main(page).locator('a[href^="/playlists/FRIEND"]:visible').first().waitFor({ timeout: 10_000 });
      r.playlistsShown = (await main(page).innerText()).match(/FRIEND[AB]-only-playlist-1/)?.[0];
      r.pageUid = await pageUid(page);
      await page.screenshot({ path: path.join(dir, "soft-exit-playlists.png") });
      const tile = main(page).locator(`a[href="/playlists/${PEOPLE.FRIENDA.playlists[0].id}"]`).first();
      if (await tile.isVisible().catch(() => false)) {
        await tile.click();
        const row = main(page).getByText("FRIENDA-only-song-1", { exact: true }).first();
        r.aRowsShown = await row.waitFor({ timeout: 4000 }).then(() => true, () => false);
        if (r.aRowsShown) await row.dblclick({ timeout: 3000 }).catch((e) => (r.dbl = String(e).slice(0, 120)));
        await sleep(2000);
      }
      r.sameDocumentAtEnd = await page.evaluate(() => window.__doc === 1).catch(() => null);
      r.writes = calls().slice(from).filter((c) => c.method !== "GET");
      return r;
    },
    // A logs out (soft redirect to /signed-out), B signs in in another tab, A's tab presses "sign in".
    async "after-log-out"(profile, page) {
      await page.goto("/home");
      await hydrated(page);
      await page.evaluate(() => (window.__doc = 1));
      await page.getByRole("button", { name: copy("SH3") }).click();
      await page.getByText(copy("SH4"), { exact: true }).click();
      await page.waitForURL("**/signed-out");
      await profile.ctx.addCookies([bCookie]);
      await page.getByRole("link", { name: copy("AC4") }).click();
      await page.waitForURL("**/home");
      const r = { sameDocument: await page.evaluate(() => window.__doc === 1) };
      await tab(page, "/playlists");
      await main(page).locator('a[href^="/playlists/FRIEND"]:visible').first().waitFor({ timeout: 10_000 });
      r.playlistsShown = (await main(page).innerText()).match(/FRIEND[AB]-only-playlist-1/)?.[0];
      return r;
    },
    // The page's own render: A's tab opens A's playlist by a click after B signed in.
    async "page-render"(profile, page) {
      await page.goto("/playlists");
      await hydrated(page);
      await page.evaluate(() => (window.__doc = 1));
      await profile.ctx.addCookies([bCookie]);
      const from = calls().length;
      const id = PEOPLE.FRIENDA.playlists[1].id;
      await main(page).locator(`a[href="/playlists/${id}"]`).first().click();
      await page.waitForFunction(() => window.__doc === undefined, null, { timeout: 15_000 }).catch(() => {});
      await sleep(1500);
      const db = path.join(stores, `lb-u-${uid.FRIENDB}.db`);
      return {
        reloaded: await page.evaluate(() => window.__doc === undefined),
        spotifyReadsOfAsPlaylistAsB: calls().slice(from).filter((c) => JSON.stringify(c).includes(id)).map((c) => `${c.method} ${c.path ?? c.url} ${c.owner ?? c.who ?? c.tag ?? ""} ${c.status ?? ""}`),
        rowsInBsStore: [look(db, "SELECT count(*) AS n FROM playlist_tracks WHERE playlist_id = ?", id)[0].n, look(db, "SELECT count(*) AS n FROM meta WHERE key = ?", `plhead:${id}`)?.[0]?.n],
      };
    },
    // Two idle A tabs, nothing held back: each should load once more and then stay.
    async "idle-two-tabs"(profile, page) {
      const p2 = await profile.ctx.newPage();
      const loads = [0, 0];
      await page.goto("/home");
      await p2.goto("/playlists");
      await hydrated(page);
      await hydrated(p2);
      page.on("load", () => loads[0]++);
      p2.on("load", () => loads[1]++);
      await profile.ctx.addCookies([bCookie]);
      const t0 = Date.now();
      while (Date.now() - t0 < 40_000 && !(loads[0] && loads[1])) await sleep(250);
      const firstReloadMs = Date.now() - t0;
      await sleep(12_000); // a loop would reload again
      return { loads, firstReloadMs, uids: [await pageUid(page), await pageUid(p2)] };
    },
    // A's tab leaves the shell for a legal page, comes back signed in as B with no reload, and goes Back to A's
    // playlist, which Next's router still holds; then the person plays a row of it.
    async "router-back"(profile, page) {
      // Its polls held back: an answer naming B would reload the tab before the person gets to Back.
      await page.route(/\/api\/(now-playing|sync)/, (route) => route.abort());
      await openA(page);
      await soft(page, "/privacy");
      await page.waitForURL("**/privacy");
      await profile.ctx.addCookies([bCookie]); // B signs in in another tab
      await page.getByRole("link", { name: copy("LG57") }).click();
      await page.waitForURL("**/home");
      const r = { sameDocumentOnBsHome: await page.evaluate(() => window.__doc === 1).catch(() => "reloading") };
      return { ...r, ...(await backAndPlay(page, "**/playlists/*", 2)) };
    },
    // The same Back after B's Home loaded as a document of its own, as a sign-in does: the browser's cache. The
    // app's pages are no-store, which keeps them out of Chromium's; "kept" drops that header on the way (KEPT), as
    // for a browser that keeps such a page.
    async "document-back"(profile, page) {
      return documentBack(profile, page);
    },
    async "document-back-kept"(profile, page) {
      return documentBack(profile, page);
    },
    // Back to A's page after a full navigation away: the browser's back/forward cache.
    async bfcache(profile, page) {
      await page.goto("/home");
      await hydrated(page);
      await page.evaluate(() => { window.__doc = 1; addEventListener("pageshow", (e) => (window.__persisted = e.persisted)); });
      await page.goto("/privacy");
      await profile.ctx.addCookies([bCookie]);
      await page.goBack();
      await sleep(3000);
      return { restored: await page.evaluate(() => window.__persisted === true), sameDocument: await page.evaluate(() => window.__doc === 1), pageUid: await pageUid(page) };
    },
  };
  const queue = Object.entries(CASES).filter(([id]) => !only || only.includes(id));
  const one = async ([id, run]) => {
    const profile = await newProfile(b, srv, [], id.endsWith("-kept") ? KEPT : {});
    try {
      const page = await signIn(profile, "FRIENDA");
      page.setDefaultTimeout(12_000);
      out[id] = await run(profile, page);
    } catch (e) {
      out[id] = { threw: String(e?.stack ?? e).slice(0, 500) };
    }
    console.log(id, JSON.stringify(out[id]));
    await profile.ctx.close();
  };
  // Three at a time: eight at once ran past the page's load timeout on a loaded Mac.
  await Promise.all([1, 2, 3].map(async () => {
    while (queue.length) await one(queue.shift());
  }));
} finally {
  await browser.close().catch(() => {});
  await server.close().catch(() => {});
  keeper.close();
  if (srv) await stopServer(srv);
  cleanupSecrets(secrets);
  writeFileSync(path.join(dir, "review.json"), JSON.stringify(out, null, 2));
}
/** A's page may act for B only once the tab is B's own: a document opened as B. */
const bad = Object.entries(out).filter(([, r]) =>
  r.threw || r.writes?.length || r.spotifyReadsOfAsPlaylistAsB?.length || r.rowsInBsStore?.some((n) => n) || (r.writesAsB?.length && r.asDocument !== "a new one"));
console.log(bad.length ? `FAILED: ${bad.map(([id]) => id).join(", ")}` : `${Object.keys(out).length} cases passed`);
process.exit(bad.length ? 1 : 0);
