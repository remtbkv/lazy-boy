#!/usr/bin/env node
// The signed-in chrome's geometry by screen (lane 72712): a production build under `next start`, one synthetic owner,
// headless Chromium, on the rehearsal harness (lib.mjs, browser.mjs), so it touches no Spotify, Turso, Vercel, Zenbook
// or anyone's data: the server's preload refuses every non-loopback connection (checked first, /plant-egress), the
// browser aborts every non-loopback request, and every store is a throwaway file under the run directory.
//
//   node tests/rehearsal/layout-geometry.mjs --dir <run dir> [--out <file.json>] [--port 3150] [--project <dir>]
//     [--shots <dir>]
//
// Build first (`npm run build` in the project); this script does not. --project runs another checkout's build (its
// own .next) under this checkout's harness, so one script measures before and after.
//
// Per viewport (360x740 and 390x844 as a phone, 1280x800, 1440x900, 1920x1080) and per now-playing state (idle:
// /api/now-playing answers null; playing: a long title), it reads:
//   short   /playlists/geoshort (3 songs): how far the document scrolls past the window (scrollHeight - innerHeight),
//           and the boxes that add up to it (header, main, main's bottom padding, #den-root, body)
//   long    /playlists/geolong (150 songs), scrolled to the end: the last row's bottom, the window's height and the
//           top of any fixed element along the bottom edge (a dock), so the last row is shown to be reachable
//   header  the header row's scrollWidth against its width, the page's horizontal overflow, and every header text
//           element that wraps or is cut (its scrollWidth over its width, or two lines where one is set)
// The playlist pages' background snapshot check (/api/playlists/<id>/tracks) is answered "unchanged" in the browser,
// so the seeded rows stay as seeded.
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { closeBrowser, launchBrowser, newProfile, sessionCookie, signIn } from "./browser.mjs";
import { cleanupSecrets, ctl, Jar, makeSecrets, quiet, req, runScript, sleep, startServer, stopServer, write } from "./lib.mjs";

const argv = process.argv.slice(2);
const opt = (k, d) => {
  const i = argv.indexOf(k);
  return i >= 0 ? argv[i + 1] : d;
};
const dir = path.resolve(opt("--dir", "geometry-run"));
const outFile = path.resolve(opt("--out", path.join(dir, "geometry.json")));
const port = Number(opt("--port", 3150));
const project = opt("--project", null);
const shots = opt("--shots", null);
mkdirSync(dir, { recursive: true });
if (shots) mkdirSync(shots, { recursive: true });
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);

const VIEWPORTS = [
  { name: "360", width: 360, height: 740, phone: true },
  { name: "390", width: 390, height: 844, phone: true },
  { name: "1280x800", width: 1280, height: 800 },
  { name: "1440x900", width: 1440, height: 900 },
  { name: "1920x1080", width: 1920, height: 1080 },
];

const PLAYING = {
  track: {
    id: "geo00000",
    title: "Everything Everywhere All at Once (Extended Version)",
    artist: "A Rather Long Artist Name and the Orchestra",
    albumImage: null,
    album: "Album",
  },
  isPlaying: true,
  progressMs: 30_000,
  durationMs: 240_000,
  context: { name: "geolong", type: "playlist" },
};

/** Two playlists into the owner's database: geoshort (3 songs) and geolong (150), each with a stored snapshot so the
 *  page renders from the store, and the library version bumped so no cached read hides them. */
function seed(file, nowMs) {
  const d = new DatabaseSync(file);
  d.exec("PRAGMA busy_timeout = 15000");
  d.exec("BEGIN");
  const insT = d.prepare("INSERT OR REPLACE INTO tracks (id, name, artist, uri, album, album_image, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const insP = d.prepare("INSERT OR REPLACE INTO playlists (id, name, owner_id, image, track_count, position) VALUES (?, ?, ?, ?, ?, ?)");
  const insPT = d.prepare("INSERT OR REPLACE INTO playlist_tracks (playlist_id, position, track_id, added_at) VALUES (?, ?, ?, ?)");
  const setMeta = d.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  for (let i = 0; i < 150; i++) {
    insT.run(`geo${String(i).padStart(5, "0")}`, `Song number ${i + 1}`, `Artist ${i % 17}`, `spotify:track:geo${i}`, `Album ${i % 9}`, null, 200_000);
  }
  [["geoshort", "A short playlist", 3], ["geolong", "A long playlist", 150]].forEach(([id, name, n], k) => {
    insP.run(id, name, "ADMINxspotify", null, n, 900 + k);
    for (let pos = 0; pos < n; pos++) insPT.run(id, pos, `geo${String(pos).padStart(5, "0")}`, "2025-01-01T00:00:00.000Z");
    setMeta.run(`plsnap:${id}`, `snap-${id}`);
  });
  d.prepare(`INSERT INTO meta (key, value) VALUES ('library_seq', '1') ON CONFLICT(key) DO UPDATE SET value = CAST(meta.value AS INTEGER) + 1`).run();
  setMeta.run("library_synced_at", new Date(nowMs).toISOString());
  d.exec("COMMIT");
  d.close();
}

async function setupServer(secrets, browser, blocked) {
  const stores = path.join(dir, "stores");
  mkdirSync(stores, { recursive: true });
  const { USER_SCHEMA_STATEMENTS, userMetaStatement } = await import("../../src/lib/user-schema.ts");
  const meta = userMetaStatement(secrets.OWNER_UID, randomBytes(16).toString("hex"));
  write(path.join(stores, "lazyboy.db"), [...USER_SCHEMA_STATEMENTS, { sql: meta.sql, args: meta.args }]);
  write(path.join(stores, "telemetry.db"), []);
  const p2 = runScript(dir, stores, "scripts/phase2-app-db.mjs", ["--org", "rehearsal"], {
    OWNER_UID: secrets.OWNER_UID,
    SPOTIFY_OWNER_ID: secrets.SPOTIFY_OWNER_ID,
    REHEARSAL_CLOCK_OFFSET_MS: "0",
  });
  if (p2.status !== 0) throw new Error(`phase2-app-db.mjs: ${p2.out}`);
  const srv = await startServer({
    dir,
    name: "G",
    port,
    offset: 0,
    stores,
    project: project ? path.resolve(project) : undefined,
    env: {
      AUTH_SECRET: secrets.AUTH_SECRET,
      CRON_SECRET: secrets.CRON_SECRET,
      CRON_SECRET_EXT: secrets.CRON_SECRET_EXT,
      TOKEN_KEYS: secrets.TOKEN_KEYS,
      SPOTIFY_CLIENT_ID: secrets.SPOTIFY_CLIENT_ID,
      SPOTIFY_CLIENT_SECRET: secrets.SPOTIFY_CLIENT_SECRET,
      SPOTIFY_OWNER_ID: secrets.SPOTIFY_OWNER_ID,
      OWNER_UID: secrets.OWNER_UID,
      VERCEL_ENV: "production",
      SIGNUPS: "invite",
      TZ: "UTC",
    },
  });
  log(`server up: pid ${srv.pid}, port ${port}, project ${project ?? "(this checkout)"}`);
  const g = await ctl(srv, "/plant-egress");
  if (!(g.fetch === "REHEARSAL_EGRESS" && g.socket === "REHEARSAL_EGRESS" && g.dns === "REHEARSAL_EGRESS" && g.store === "REHEARSAL_STORE_REFUSED")) {
    await stopServer(srv);
    throw new Error(`the egress guard let a planted call through: ${JSON.stringify(g)}`);
  }
  const signer = await newProfile(browser, srv, blocked);
  await signer.ctx.route((u) => u.pathname === "/home", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>lab</title>" }));
  await (await signIn(signer, "ADMIN")).close();
  const cookie = await sessionCookie(signer);
  await signer.ctx.close();
  if (!cookie) throw new Error("no session cookie after sign-in");
  const jar = new Jar();
  jar.set("authjs.session-token", cookie);
  jar.uid = secrets.OWNER_UID;
  const s = await req(srv, "/api/sync", { method: "POST", jar });
  await quiet(srv, 500);
  seed(path.join(stores, "lazyboy.db"), Date.now());
  log(`/api/sync ${s.status}, seeded geoshort and geolong`);
  return { srv, cookie };
}

const HEADER = () => {
  const r = (el) => {
    const b = el.getBoundingClientRect();
    return { left: Math.round(b.left * 10) / 10, right: Math.round(b.right * 10) / 10, top: Math.round(b.top), height: Math.round(b.height * 10) / 10, width: Math.round(b.width * 10) / 10 };
  };
  const header = document.querySelector("#den-root header");
  const row = header?.firstElementChild;
  const doc = document.documentElement;
  const cut = [];
  if (row) {
    for (const el of row.querySelectorAll("a, span, p, button")) {
      const text = (el.textContent ?? "").trim();
      if (!text || el.children.length > 0) continue;
      const cs = getComputedStyle(el);
      const range = document.createRange();
      range.selectNodeContents(el);
      const lines = new Set([...range.getClientRects()].filter((q) => q.width > 0).map((q) => Math.round(q.top))).size;
      const clipped = el.scrollWidth - el.clientWidth;
      const intended = cs.textOverflow === "ellipsis" || el.closest(".den-np") !== null;
      if (clipped > 1 && !intended) cut.push({ text: text.slice(0, 40), clipped, how: "scroll" });
      if (lines > 1 && !intended) cut.push({ text: text.slice(0, 40), lines, how: "wrap" });
    }
  }
  const kids = row ? [...row.children].map((c) => ({ tag: c.tagName.toLowerCase(), ...r(c) })) : [];
  // The room left in the row: the logo's slot takes it (chrome.tsx), so it is the slot's width beyond the logo's own.
  // 0 means an item is giving up width to fit; the mark's box narrowing from its 360 px idle width shows it.
  const slot = row?.querySelector("[data-logo-slot]");
  const logo = slot?.querySelector("img");
  const rowSlack = slot && logo ? Math.round((slot.getBoundingClientRect().width - logo.getBoundingClientRect().width) * 10) / 10 : null;
  return {
    innerWidth,
    clientWidth: doc.clientWidth,
    pageOverflowX: doc.scrollWidth - doc.clientWidth,
    rowScrollWidth: row?.scrollWidth ?? null,
    rowClientWidth: row?.clientWidth ?? null,
    rowOverflow: row ? row.scrollWidth - row.clientWidth : null,
    rowSlack,
    markWidth: kids[0]?.width ?? null,
    rightmost: kids.length ? Math.max(...kids.map((k) => k.right)) : null,
    kids,
    navLinks: row ? [...row.querySelectorAll("nav a")].map((a) => ({ text: a.textContent, ...r(a) })) : [],
    cut,
  };
};

const SHORT = () => {
  const doc = document.documentElement;
  const h = (sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const b = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return { top: Math.round(b.top + scrollY), height: Math.round(b.height * 10) / 10, padTop: cs.paddingTop, padBottom: cs.paddingBottom, minHeight: cs.minHeight };
  };
  const rows = document.querySelectorAll('li[id^="t-"]').length;
  return {
    innerHeight,
    scrollHeight: doc.scrollHeight,
    overflowY: doc.scrollHeight - innerHeight,
    rows,
    body: h("body"),
    root: h("#den-root"),
    header: h("#den-root header"),
    main: h("#den-root main"),
  };
};

// The list scrolls inside its own box from sm up (track-list.tsx) and with the page below it: both go to their end.
const LONG = () => {
  scrollTo(0, document.documentElement.scrollHeight);
  const box = document.querySelector('li[id^="t-"]')?.closest(".thin-scroll");
  if (box) box.scrollTop = box.scrollHeight;
  const rows = [...document.querySelectorAll('li[id^="t-"]')];
  const last = rows.at(-1);
  const b = last?.getBoundingClientRect();
  const docks = [];
  for (const el of document.querySelectorAll("#den-root *")) {
    const cs = getComputedStyle(el);
    if (cs.position !== "fixed" || cs.display === "none" || cs.visibility === "hidden") continue;
    const r = el.getBoundingClientRect();
    if (r.height > 0 && r.width > 0 && r.bottom >= innerHeight - 2 && r.top > innerHeight / 2) docks.push({ cls: String(el.className).slice(0, 60), top: Math.round(r.top) });
  }
  const dockTop = docks.length ? Math.min(...docks.map((d) => d.top)) : null;
  const doc = document.documentElement;
  return {
    innerHeight,
    pageOverflowY: doc.scrollHeight - innerHeight,
    scrollY: Math.round(scrollY),
    boxBottom: box ? Math.round(box.getBoundingClientRect().bottom) : null,
    rows: rows.length,
    lastRowBottom: b ? Math.round(b.bottom) : null,
    dockTop,
    docks,
    lastRowClear: b ? Math.round((dockTop ?? innerHeight) - b.bottom) : null,
  };
};

async function measure(browser, S, vp, state, blocked) {
  const p = await newProfile(browser, S.srv, blocked, {
    viewport: { width: vp.width, height: vp.height },
    ...(vp.phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 3 } : {}),
    timezoneId: "America/New_York",
    locale: "en-US",
  });
  await p.ctx.addCookies([{ name: "authjs.session-token", value: S.cookie, url: S.srv.origin }]);
  await p.ctx.route(/\/api\/playlists\/[^/]+\/tracks$/, (route) => route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true,"changed":false}' }));
  // The server's own answer (its uid and build id), with `playing` set to the state measured.
  await p.ctx.route(/\/api\/now-playing/, async (route) => {
    const res = await route.fetch();
    const body = res.ok() ? await res.json() : {};
    await route.fulfill({ response: res, json: { ...body, playing: state === "playing" ? PLAYING : null } });
  });
  const page = await p.ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e.message).slice(0, 200)));
  const out = { viewport: vp.name, state };
  await page.goto("/playlists/geoshort");
  await page.waitForSelector('li[id^="t-"]', { timeout: 30_000 });
  if (state === "playing") await page.waitForSelector(".den-np button, .den-np a", { timeout: 15_000 }).catch(() => errors.push("no now-playing control"));
  await sleep(1200);
  out.short = await page.evaluate(SHORT);
  out.header = await page.evaluate(HEADER);
  if (shots) await page.screenshot({ path: path.join(shots, `${vp.name}-${state}-short.png`) });
  await page.goto("/playlists/geolong");
  await page.waitForSelector('li[id^="t-"]', { timeout: 30_000 });
  await sleep(1200);
  out.long = await page.evaluate(LONG);
  await sleep(300);
  out.long = await page.evaluate(LONG);
  if (shots) await page.screenshot({ path: path.join(shots, `${vp.name}-${state}-long-end.png`) });
  out.errors = errors;
  await p.ctx.close();
  return out;
}

let browser = null;
let secrets = null;
let S = null;
const out = { project: project ? path.resolve(project) : "(this checkout)", results: [] };
try {
  secrets = makeSecrets(dir);
  browser = await launchBrowser();
  const blocked = [];
  S = await setupServer(secrets, browser, blocked);
  for (const vp of VIEWPORTS) {
    for (const state of ["idle", "playing"]) {
      const r = await measure(browser, S, vp, state, blocked);
      out.results.push(r);
      log(
        `${vp.name} ${state}: short overflowY ${r.short.overflowY} (rows ${r.short.rows}) | long overflowY ${r.long.pageOverflowY}, last row clear ${r.long.lastRowClear} (rows ${r.long.rows}, dock ${r.long.dockTop})` +
          ` | header row overflow ${r.header.rowOverflow}, slack ${r.header.rowSlack}, page overflowX ${r.header.pageOverflowX}, rightmost ${r.header.rightmost}/${r.header.clientWidth}, cut ${r.header.cut.length}` +
          (r.errors.length ? ` | errors ${r.errors.length}` : ""),
      );
    }
  }
  out.blockedHosts = [...new Set(blocked.map((u) => new URL(u).hostname))];
} catch (e) {
  out.failed = String(e?.stack ?? e);
  log(`failed: ${out.failed}`);
} finally {
  writeFileSync(outFile, JSON.stringify(out, null, 2));
  await closeBrowser(browser);
  if (S) await stopServer(S.srv);
  if (secrets) cleanupSecrets(secrets);
}
log(`wrote ${outFile}`);
process.exit(out.failed ? 1 : 0);
