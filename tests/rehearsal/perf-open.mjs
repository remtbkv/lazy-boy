#!/usr/bin/env node
// The lab measurement of an open of Home and a search (lane 71793; lane 71782's REPORT §7 item 3): a production
// build under `next start`, one synthetic owner of Rem's measured size, headless Chromium. Built on the rehearsal
// harness (lib.mjs, browser.mjs), so it touches no Spotify, Turso, Vercel, Zenbook or anyone's data: the preload
// refuses every non-loopback connection from the server (checked first, /plant-egress), the browser aborts every
// non-loopback request, and every store is a throwaway file under the run directory.
//
//   node tests/rehearsal/perf-open.mjs --dir <run dir> --out <file.json> [--runs 3] [--port 3140] [--cpu 1,4] [--b <dir>]
//     [--keyreps N] [--root] [--hist]
//
// Build first (`npm run build`); this script does not. Per CPU rate (CDP Emulation.setCPUThrottlingRate) and run,
// a fresh browser profile holding only the session cookie, then:
//   first    /home in the empty profile
//   repeat   /home again in a new tab of the same profile (the browser's IndexedDB copy present)
//   tabback  from that tab: the header's Playlists link, then its Home link
//   keys     in the Home search box: "a", "e", then "the night" typed one character at a time; each keystroke
//            timed from its input event to the frame after the results list shows that query
//   root     with --root, last: `/` in a new tab of the same profile, the bare-domain open, with the navigation's
//            redirect count and time (redirectEnd - redirectStart) and the path it ends on
// Search is ready when the set is in memory: the first `lb:index-idb` (built from the browser's copy) or
// `lb:history-ready` (the network pair landed) or `lb:index-memo` (a set this tab already built) mark, whichever comes
// first. With --hist (lane 72727) an open also waits, up to 60 s, for `lb:history-ready` before its marks are read,
// so a history that lands after search is ready is still measured.
//
// Data (seeded, the same every run): docs/multi-user/01d-search.md §2.1's sizes, as lane 71782's bench used them:
// 13,960 identities, 6,457 in 114 playlists, 11,358 played, 21,559 plays of which 7,529 are catalog (backfill).
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { closeBrowser, launchBrowser, newProfile, sessionCookie, signIn } from "./browser.mjs";
import { cleanupSecrets, ctl, Jar, makeSecrets, quiet, req, runScript, sleep, startServer, stopServer, write } from "./lib.mjs";
import { copy } from "./copy.mjs";

const argv = process.argv.slice(2);
const opt = (k, d) => {
  const i = argv.indexOf(k);
  return i >= 0 ? argv[i + 1] : d;
};
const dir = path.resolve(opt("--dir", "perf-run"));
const outFile = path.resolve(opt("--out", path.join(dir, "perf.json")));
const runs = Number(opt("--runs", 3));
const port = Number(opt("--port", 3140));
const cpus = opt("--cpu", "1,4").split(",").map(Number);
const latency = Number(opt("--latency", 0));
mkdirSync(dir, { recursive: true });
const log = (...a) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...a);

// ---- the synthetic owner -------------------------------------------------------------------------------------
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const COMMON = ["love", "the", "you", "me", "night", "baby", "heart", "time", "girl", "day", "life", "dance", "blue",
  "summer", "rain", "fire", "in", "of", "my", "a", "to", "and", "on", "all", "one"];

/** Rem-sized rows into the owner's database, then the meta rows the app derives from them dropped or bumped, so its
 *  own code rebuilds each (the segment versions, the Home payload, the all-time totals, the library version). */
function seedOwner(file, nowMs) {
  const r = rng(71793);
  const dict = readFileSync("/usr/share/dict/words", "utf8").split("\n").filter((w) => /^[a-z]{3,9}$/.test(w));
  const words = Array.from({ length: 6000 }, () => dict[Math.floor(r() * dict.length)]);
  const cap = (w) => w[0].toUpperCase() + w.slice(1);
  const word = () => cap(r() < 0.35 ? COMMON[Math.floor(r() * COMMON.length)] : words[Math.floor(r() * words.length)]);
  const phrase = (min, max) => Array.from({ length: min + Math.floor(r() * (max - min + 1)) }, word).join(" ");
  const hex = () => Math.floor(r() * 0xffffffff).toString(16).padStart(8, "0");
  const artists = Array.from({ length: 2600 }, () => phrase(1, 2));
  const TOTAL = 13960, LIB = 6457, HIST = 11358, REAL_IDS = 4187, REAL_PLAYS = 21559 - 7529, CATALOG_PLAYS = 7529;
  const ids = [];
  const seen = new Set();
  while (ids.length < TOTAL) {
    const name = phrase(1, 4);
    const artist = artists[Math.floor(Math.pow(r(), 1.6) * artists.length)];
    const k = `${artist.toLowerCase()}\n${name.toLowerCase()}`;
    if (seen.has(k)) continue;
    seen.add(k);
    ids.push({ id: `lab${String(ids.length).padStart(5, "0")}`, name, artist, album: phrase(1, 3), image: `https://i.scdn.co/image/ab67616d00004851${hex()}${hex()}${hex()}` });
  }
  const playlists = Array.from({ length: 114 }, () => phrase(1, 3));
  const members = playlists.map(() => []);
  for (let i = 0; i < LIB; i++) {
    const a = Math.floor(r() * 114);
    members[a].push(ids[i].id);
    if (r() < 0.15) {
      const b = Math.floor(r() * 114);
      if (b !== a) members[b].push(ids[i].id);
    }
  }
  const d = new DatabaseSync(file);
  d.exec("PRAGMA busy_timeout = 15000");
  d.exec("BEGIN");
  const insT = d.prepare("INSERT INTO tracks (id, name, artist, uri, album, album_image, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?)");
  for (const t of ids) insT.run(t.id, t.name, t.artist, `spotify:track:${t.id}`, t.album, t.image, 200_000);
  const insP = d.prepare("INSERT INTO playlists (id, name, owner_id, image, track_count, position) VALUES (?, ?, ?, ?, ?, ?)");
  const insPT = d.prepare("INSERT INTO playlist_tracks (playlist_id, position, track_id, added_at) VALUES (?, ?, ?, ?)");
  const insC = d.prepare("INSERT OR IGNORE INTO contexts (uri, name, type, checked_at) VALUES (?, ?, ?, ?)");
  const stamp = new Date(nowMs).toISOString();
  playlists.forEach((name, k) => {
    insP.run(`labpl${k}`, name, "ADMINxspotify", null, members[k].length, 100 + k);
    members[k].forEach((tid, pos) => insPT.run(`labpl${k}`, pos, tid, "2025-01-01T00:00:00.000Z"));
    insC.run(`spotify:playlist:labpl${k}`, name, "playlist", stamp);
  });
  for (let k = 0; k < 500; k++) insC.run(`spotify:album:labal${k}`, phrase(1, 3), "album", stamp);
  const insPl = d.prepare(
    "INSERT OR IGNORE INTO plays (track_id, played_at, context_type, context_uri, ctx_orphan, skipped, listened_ms) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const hist = ids.slice(TOTAL - HIST);
  const real = hist.slice(0, REAL_IDS);
  const cat = hist.slice(REAL_IDS);
  const from = Date.parse("2026-05-01T00:00:00.000Z");
  const to = nowMs - 3_600_000;
  for (let i = 0; i < REAL_PLAYS; i++) {
    const t = real[Math.floor(Math.pow(r(), 1.8) * real.length)];
    const at = new Date(from + Math.floor(r() * (to - from))).toISOString();
    const k = r();
    const ctx = k < 0.6 ? ["playlist", `spotify:playlist:labpl${Math.floor(r() * 114)}`] : k < 0.8 ? ["album", `spotify:album:labal${Math.floor(r() * 500)}`] : [null, null];
    const skipped = r() < 0.12 ? 1 : 0;
    insPl.run(t.id, at, ctx[0], ctx[1], 0, skipped, skipped ? 15_000 : 200_000);
  }
  const catFrom = Date.parse("2019-01-01T00:00:00.000Z");
  const catTo = Date.parse("2026-04-30T00:00:00.000Z");
  for (let i = 0; i < CATALOG_PLAYS; i++) {
    const t = i < cat.length ? cat[i] : cat[Math.floor(r() * cat.length)];
    insPl.run(t.id, new Date(catFrom + Math.floor(r() * (catTo - catFrom))).toISOString(), "backfill", null, 0, 0, 200_000);
  }
  d.exec(`DELETE FROM meta WHERE (key >= 'seg_seq:' AND key < 'seg_seq;') OR key IN ('seg_seq_through', 'home_payload')`);
  for (const k of ["write_seq", "library_seq"]) {
    d.prepare(`INSERT INTO meta (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = CAST(meta.value AS INTEGER) + 1`).run(k);
  }
  d.prepare(`INSERT INTO meta (key, value) VALUES ('alltime_dirty', '1') ON CONFLICT(key) DO UPDATE SET value = '1'`).run();
  d.prepare(`INSERT INTO meta (key, value) VALUES ('library_synced_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(stamp);
  d.exec("COMMIT");
  const n = d.prepare("SELECT (SELECT count(*) FROM tracks) t, (SELECT count(*) FROM plays) p, (SELECT count(*) FROM playlist_tracks) pt, (SELECT count(*) FROM playlists) pl").get();
  d.close();
  return n;
}

// ---- the browser side --------------------------------------------------------------------------------------
// Long tasks, and each search keystroke from its input event to the frame after the list shows its query.
const INIT = `(() => {
  window.__lt = [];
  try {
    new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__lt.push([Math.round(e.startTime), Math.round(e.duration)]); })
      .observe({ type: "longtask", buffered: true });
  } catch {}
  window.__keys = [];
  document.addEventListener("input", (e) => {
    const el = e.target;
    if (!(el instanceof HTMLInputElement)) return;
    const want = el.value.trim();
    if (!want) return;
    const t0 = e.timeStamp;
    const step = () => {
      const res = document.querySelector("[data-search-results]");
      const hit = !!res && res.dataset.query === want;
      if (hit || performance.now() - t0 > 5000) {
        requestAnimationFrame(() => setTimeout(() => window.__keys.push({ q: want, ms: Math.round((performance.now() - t0) * 10) / 10, hit, rows: res ? Number(res.dataset.rows || 0) : 0 }), 0));
      } else requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }, true);
})();`;

const COLLECT = () => {
  const nav = performance.getEntriesByType("navigation")[0];
  const marks = {};
  for (const m of performance.getEntriesByType("mark")) if (m.name.startsWith("lb:")) (marks[m.name] ??= []).push(Math.round(m.startTime));
  const res = performance
    .getEntriesByType("resource")
    .filter((x) => new URL(x.name).hostname === "127.0.0.1")
    .map((x) => ({ p: new URL(x.name).pathname, start: Math.round(x.startTime), end: Math.round(x.responseEnd), tx: x.transferSize, body: x.decodedBodySize, type: x.initiatorType }));
  return {
    redirects: nav ? nav.redirectCount : null,
    redirectMs: nav ? Math.round(nav.redirectEnd - nav.redirectStart) : null,
    path: location.pathname,
    ttfb: nav ? Math.round(nav.responseStart) : null,
    dcl: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
    load: nav ? Math.round(nav.loadEventEnd) : null,
    docTx: nav ? nav.transferSize : null,
    fcp: Math.round(performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? -1),
    marks,
    res,
    lt: window.__lt ?? [],
    keys: window.__keys ?? [],
  };
};

const READY = () => ["lb:index-idb", "lb:history-ready", "lb:index-memo"].some((n) => performance.getEntriesByName(n).length > 0);
const HIST_READY = () => performance.getEntriesByName("lb:history-ready").length > 0;
const waitHist = argv.includes("--hist");

async function measurePage(p, cpu, errors) {
  const page = await p.ctx.newPage();
  const cdp = await p.ctx.newCDPSession(page);
  if (cpu > 1) await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu });
  // --latency <ms> (lane 72717): every request's round trip, as production's network adds it (the loopback has none).
  if (latency > 0) {
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions", { offline: false, latency, downloadThroughput: -1, uploadThroughput: -1 });
  }
  const reqs = [];
  page.on("request", (rq) => {
    const u = new URL(rq.url());
    if (u.hostname !== "127.0.0.1") return;
    const h = rq.headers();
    const kind = h["next-action"] ? "action" : h["rsc"] === "1" || u.searchParams.has("_rsc") ? (h["next-router-prefetch"] ? "rsc-prefetch" : "rsc") : rq.resourceType();
    reqs.push({ at: Date.now(), m: rq.method(), p: u.pathname, kind });
    inflight.add(rq);
    net.changed = Date.now();
  });
  const inflight = new Set();
  const net = { changed: Date.now() };
  const done = (rq) => {
    if (inflight.delete(rq)) net.changed = Date.now();
  };
  page.on("requestfinished", done);
  page.on("requestfailed", done);
  page.on("pageerror", (e) => errors.push(String(e.message).slice(0, 300)));
  page.on("console", (m) => {
    // The page's album art is aborted on purpose (no outside host); every other error is kept.
    if (m.type() === "error" && m.text() !== "Failed to load resource: net::ERR_FAILED") errors.push(m.text().slice(0, 300));
  });
  page.__quiet = async (ms = 1000, timeout = 20_000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (inflight.size === 0 && Date.now() - net.changed >= ms) return true;
      await sleep(50);
    }
    return false;
  };
  return { page, reqs, cdp };
}

function searchReady(marks, after = -1) {
  const c = [...(marks["lb:index-memo"] ?? []).map((t) => ["memo", t]), ...(marks["lb:index-idb"] ?? []).map((t) => ["idb", t]), ...(marks["lb:history-ready"] ?? []).map((t) => ["net", t])]
    .filter(([, t]) => t > after)
    .sort((a, b) => a[1] - b[1]);
  return c[0] ? { ms: c[0][1] - Math.max(after, 0), via: c[0][0] } : null;
}


// --profile (lane 72717): each measured open's main-thread CPU profile, written beside --out as
// <out>.<label>.<n>.cpuprofile (Chrome's format; DevTools opens it).
const profile = argv.includes("--profile");
let profiles = 0;

async function openHome(p, cpu, errors, at = "/home", label = "open") {
  const { page, reqs, cdp } = await measurePage(p, cpu, errors);
  if (profile) {
    await cdp.send("Profiler.enable");
    await cdp.send("Profiler.setSamplingInterval", { interval: 200 });
    await cdp.send("Profiler.start");
  }
  const t0 = Date.now();
  await page.goto(at, { waitUntil: "commit" });
  await page.waitForFunction(READY, null, { timeout: 60_000, polling: 50 }).catch(() => errors.push("search never ready"));
  if (waitHist) {
    await page.waitForFunction(HIST_READY, null, { timeout: 60_000, polling: 50 }).catch(() => errors.push("history never ready"));
  }
  if (!(await page.__quiet())) errors.push("open: network never quiet");
  const m = await page.evaluate(COLLECT);
  if (profile) {
    const { profile: prof } = await cdp.send("Profiler.stop");
    writeFileSync(`${outFile}.${label}.${++profiles}.cpuprofile`, JSON.stringify(prof));
  }
  const sr = searchReady(m.marks);
  const sum = (f) => m.res.filter(f).reduce((s, x) => s + (x.tx || 0), 0);
  return {
    page,
    reqs,
    row: {
      redirects: m.redirects,
      redirectMs: m.redirectMs,
      path: m.path,
      ttfb: m.ttfb,
      fcp: m.fcp,
      dcl: m.dcl,
      dataRendered: m.marks["lb:data-rendered"]?.[0] ?? null,
      searchReady: sr?.ms ?? null,
      searchVia: sr?.via ?? null,
      historyReady: m.marks["lb:history-ready"]?.[0] ?? null,
      nowPlayingReady: m.marks["lb:now-playing-ready"]?.[0] ?? null,
      dockReady: m.marks["lb:dock-ready"]?.[0] ?? null,
      marks: m.marks,
      // Each loopback resource's path, start and response end (ms from the navigation), in start order.
      resTimes: m.res.map((x) => [x.p, x.start, x.end]).sort((a, b) => a[1] - b[1]),
      indexIdb: m.marks["lb:index-idb"]?.[0] ?? null,
      longTaskMs: m.lt.reduce((s, [, d]) => s + d, 0),
      longTasks: m.lt.length,
      requests: reqs.filter((x) => x.at >= t0).length,
      actions: reqs.filter((x) => x.kind === "action").length,
      searchBytes: sum((x) => x.p.startsWith("/api/search/")),
      searchRequests: m.res.filter((x) => x.p.startsWith("/api/search/")).length,
      scriptBytes: sum((x) => x.type === "script" || x.p.endsWith(".js")),
      reqList: reqs.map((x) => `${x.m} ${x.kind} ${x.p}`),
    },
  };
}

async function tabBack(page, reqs, errors) {
  await page.click('nav a[href="/playlists"]');
  await page.waitForURL(/\/playlists/, { timeout: 30_000 });
  if (!(await page.__quiet())) errors.push("tabback: playlists never quiet");
  const t1 = await page.evaluate(() => performance.now());
  const lt0 = (await page.evaluate(COLLECT)).lt.length;
  const n0 = reqs.length;
  await page.click('nav a[href="/home"]');
  await page
    .waitForFunction((t) => ["lb:index-idb", "lb:history-ready", "lb:index-memo"].some((n) => performance.getEntriesByName(n).some((e) => e.startTime > t)), t1, { timeout: 30_000, polling: 20 })
    .catch(() => errors.push("tabback: search never ready"));
  if (!(await page.__quiet())) errors.push("tabback: home never quiet");
  const m = await page.evaluate(COLLECT);
  const sr = searchReady(m.marks, t1);
  const rendered = (m.marks["lb:data-rendered"] ?? []).filter((t) => t > t1)[0];
  const after = reqs.slice(n0);
  return {
    homeRendered: rendered === undefined ? null : Math.round(rendered - t1),
    searchReady: sr?.ms === undefined ? null : Math.round(sr.ms),
    searchVia: sr?.via ?? null,
    longTaskMs: m.lt.slice(lt0).reduce((s, [, d]) => s + d, 0),
    requests: after.length,
    actions: after.filter((x) => x.kind === "action").length,
    searchRequests: after.filter((x) => x.p.startsWith("/api/search/")).length,
    reqList: after.map((x) => `${x.m} ${x.kind} ${x.p}`),
  };
}

const TYPED = "the night";

async function keys(page) {
  const box = page.getByPlaceholder(copy("HM64"));
  await box.click();
  for (const q of ["a", "e"]) {
    await box.fill("");
    await page.__quiet(500);
    await page.keyboard.type(q);
    await sleep(1200);
  }
  await box.fill("");
  await page.__quiet(500);
  const n0 = (await page.evaluate(COLLECT)).keys.length;
  await page.keyboard.type(TYPED, { delay: 500 });
  await sleep(1500);
  const k = (await page.evaluate(COLLECT)).keys;
  const word = k.slice(n0);
  return {
    a: k.find((x) => x.q === "a")?.ms ?? null,
    e: k.find((x) => x.q === "e")?.ms ?? null,
    typedMedian: median(word.map((x) => x.ms)),
    typedSum: Math.round(word.reduce((s, x) => s + x.ms, 0) * 10) / 10,
    typedMax: Math.max(...word.map((x) => x.ms)),
    typed: word.length,
    misses: k.filter((x) => !x.hit).length,
    raw: k,
  };
}

// ---- run ------------------------------------------------------------------------------------------------------
function median(xs) {
  const v = xs.filter((x) => typeof x === "number").sort((a, b) => a - b);
  if (!v.length) return null;
  return v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
}

/** One server on `project`'s build, its own stores, the owner signed in and seeded. */
async function setupServer(name, project, port, secrets, blocked) {
  const stores = path.join(dir, name, "stores");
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
    name,
    port,
    offset: 0,
    stores,
    project,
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
  servers.push(srv);
  log(`server ${name} up: pid ${srv.pid}, port ${port}, project ${project ?? "(this worktree)"}`);
  const g = await ctl(srv, "/plant-egress");
  if (!(g.fetch === "REHEARSAL_EGRESS" && g.socket === "REHEARSAL_EGRESS" && g.dns === "REHEARSAL_EGRESS" && g.store === "REHEARSAL_STORE_REFUSED")) {
    throw new Error(`the egress guard let a planted call through on ${name}: ${JSON.stringify(g)}`);
  }
  // Sign in through the real Auth.js callback, with /home answered by a stub so no Home render, segment or library
  // body is cached before the seed below.
  const signer = await newProfile(browser, srv, blocked);
  await signer.ctx.route((u) => u.pathname === "/home", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>lab</title>" }));
  await (await signIn(signer, "ADMIN")).close();
  const cookie = await sessionCookie(signer);
  await signer.ctx.close();
  if (!cookie) throw new Error(`no session cookie after sign-in on ${name}`);
  const jar = new Jar();
  jar.set("authjs.session-token", cookie);
  jar.uid = secrets.OWNER_UID;
  // The stand-in's recently-played lands now, not inside a measured open.
  const s = await req(srv, "/api/sync", { method: "POST", jar });
  await quiet(srv, 500);
  const seeded = seedOwner(path.join(stores, "lazyboy.db"), Date.now());
  const daily = await req(srv, "/api/cron/daily", { headers: { authorization: `Bearer ${secrets.CRON_SECRET}`, "user-agent": "vercel-cron/1.0" } });
  await quiet(srv, 500, 180_000);
  log(`${name}: /api/sync ${s.status}, seeded ${JSON.stringify(seeded)}, /api/cron/daily ${daily.status}`);
  return { name, srv, cookie, guard: g, seeded };
}

async function oneRun(S, cpu, blocked) {
  const errors = [];
  // The browser in Rem's zone, the server in UTC as Vercel's functions run: a zone-dependent render shows as React #418.
  const p = await newProfile(browser, S.srv, blocked, { timezoneId: "America/New_York", locale: "en-US" });
  await p.ctx.addCookies([{ name: "authjs.session-token", value: S.cookie, url: S.srv.origin }]);
  await p.ctx.addInitScript(INIT);
  const first = await openHome(p, cpu, errors, "/home", "first");
  await first.page.close();
  const repeat = await openHome(p, cpu, errors, "/home", "repeat");
  const back = await tabBack(repeat.page, repeat.reqs, errors);
  const k = await keys(repeat.page);
  const many = keyReps > 0 ? await manyKeys(repeat.page) : null;
  // --root (lane 71799, C7): last, in a new tab of the same profile, a bare-domain open of `/`, so the steps above
  // run as they always did.
  let root = null;
  if (rootOpen) {
    const r = await openHome(p, cpu, errors, "/");
    root = r.row;
    await r.page.close();
  }
  await p.ctx.close();
  return { first: first.row, repeat: repeat.row, tabback: back, keys: k, ...(many ? { manyKeys: many } : {}), ...(root ? { root } : {}), errors };
}

// --keyreps N: after the standard steps, N more rounds of one keystroke per query below on the same Home tab, each
// from an empty box on a quiet network, for a median over many keystrokes (a few-ms change in matching is otherwise
// lost in a loaded machine's noise).
const keyReps = Number(opt("--keyreps", 0));
const rootOpen = argv.includes("--root");
const MANY = ["a", "e", "o", "i", "s", "t", "l", "n"];

async function manyKeys(page) {
  const box = page.getByPlaceholder(copy("HM64"));
  await box.click();
  const n0 = (await page.evaluate(COLLECT)).keys.length;
  for (let rep = 0; rep < keyReps; rep++) {
    for (const q of MANY) {
      await box.fill("");
      await page.__quiet(300);
      await page.keyboard.type(q);
      await sleep(400);
    }
  }
  await sleep(800);
  const k = (await page.evaluate(COLLECT)).keys.slice(n0).filter((x) => x.q.length === 1);
  return { n: k.length, median: median(k.map((x) => x.ms)), misses: k.filter((x) => !x.hit).length, ms: k.map((x) => x.ms) };
}

function summarize(rs) {
  const pick = (f) => median(rs.map(f));
  return {
    n: rs.length,
    first_fcp: pick((r) => r.first.fcp),
    first_dataRendered: pick((r) => r.first.dataRendered),
    first_searchReady: pick((r) => r.first.searchReady),
    first_historyReady: pick((r) => r.first.historyReady),
    first_nowPlayingReady: pick((r) => r.first.nowPlayingReady),
    first_dockReady: pick((r) => r.first.dockReady),
    first_requests: pick((r) => r.first.requests),
    first_actions: pick((r) => r.first.actions),
    first_searchBytes: pick((r) => r.first.searchBytes),
    first_scriptBytes: pick((r) => r.first.scriptBytes),
    first_longTaskMs: pick((r) => r.first.longTaskMs),
    repeat_fcp: pick((r) => r.repeat.fcp),
    repeat_dataRendered: pick((r) => r.repeat.dataRendered),
    repeat_searchReady: pick((r) => r.repeat.searchReady),
    repeat_historyReady: pick((r) => r.repeat.historyReady),
    repeat_nowPlayingReady: pick((r) => r.repeat.nowPlayingReady),
    repeat_dockReady: pick((r) => r.repeat.dockReady),
    repeat_requests: pick((r) => r.repeat.requests),
    repeat_searchBytes: pick((r) => r.repeat.searchBytes),
    repeat_longTaskMs: pick((r) => r.repeat.longTaskMs),
    tabback_homeRendered: pick((r) => r.tabback.homeRendered),
    tabback_searchReady: pick((r) => r.tabback.searchReady),
    tabback_longTaskMs: pick((r) => r.tabback.longTaskMs),
    tabback_requests: pick((r) => r.tabback.requests),
    tabback_searchRequests: pick((r) => r.tabback.searchRequests),
    key_a: pick((r) => r.keys.a),
    key_e: pick((r) => r.keys.e),
    key_typedMedian: pick((r) => r.keys.typedMedian),
    key_typedMax: pick((r) => r.keys.typedMax),
    ...(rootOpen
      ? {
          root_redirects: pick((r) => r.root?.redirects),
          root_redirectMs: pick((r) => r.root?.redirectMs),
          root_ttfb: pick((r) => r.root?.ttfb),
          root_fcp: pick((r) => r.root?.fcp),
          root_dataRendered: pick((r) => r.root?.dataRendered),
        }
      : {}),
    ...(keyReps > 0 ? { key_many_median: median(rs.flatMap((r) => r.manyKeys?.ms ?? [])), key_many_n: rs.reduce((s, r) => s + (r.manyKeys?.n ?? 0), 0) } : {}),
    errors: rs.reduce((s, r) => s + r.errors.length, 0),
  };
}

// --b <project dir>: a second build (another worktree, its own node_modules) measured beside this one, the runs
// interleaved (A B, then B A) so both meet the same load on a shared machine.
const projectB = opt("--b", null);
let browser = null;
let secrets = null;
const servers = [];
const out = { started: new Date().toISOString(), runs, cpus, warmup: 1, setups: [], blocked: 0, results: [] };
try {
  secrets = makeSecrets(dir);
  browser = await launchBrowser();
  const blocked = [];
  const setups = [await setupServer("A", undefined, port, secrets, blocked)];
  if (projectB) setups.push(await setupServer("B", path.resolve(projectB), port + 2, secrets, blocked));
  out.setups = setups.map((S) => ({ name: S.name, project: S.srv.name === "A" ? "this worktree" : path.resolve(projectB), guard: S.guard, seeded: S.seeded }));
  // One discarded run per server at 1x: the server's first renders and its caches.
  for (const S of setups) await oneRun(S, 1, blocked);
  for (const cpu of cpus) {
    for (let run = 1; run <= runs; run++) {
      const order = run % 2 ? setups : [...setups].reverse();
      for (const S of order) {
        const r = await oneRun(S, cpu, blocked);
        out.results.push({ server: S.name, cpu, run, ...r });
        log(
          `${S.name} cpu ${cpu}x run ${run}: first fcp ${r.first.fcp} ready ${r.first.searchReady} (${r.first.searchVia}) req ${r.first.requests}` +
            ` | repeat fcp ${r.repeat.fcp} ready ${r.repeat.searchReady} (${r.repeat.searchVia}) req ${r.repeat.requests}` +
            ` | tabback ready ${r.tabback.searchReady} (${r.tabback.searchVia}) lt ${r.tabback.longTaskMs} req ${r.tabback.requests}` +
            ` | keys a ${r.keys.a} e ${r.keys.e} typed med ${r.keys.typedMedian} | errors ${r.errors.length}`,
        );
      }
    }
  }
  out.blocked = blocked.length;
  out.blockedHosts = [...new Set(blocked.map((u) => new URL(u).hostname))];
  out.summary = {};
  for (const S of setups) {
    for (const cpu of cpus) out.summary[`${S.name} ${cpu}x`] = summarize(out.results.filter((r) => r.server === S.name && r.cpu === cpu));
  }
} catch (e) {
  out.failed = String(e?.stack ?? e);
  log(`failed: ${out.failed}`);
} finally {
  writeFileSync(outFile, JSON.stringify(out, null, 2));
  await closeBrowser(browser);
  for (const s of servers) await stopServer(s);
  if (secrets) cleanupSecrets(secrets);
}
log(`wrote ${outFile}`);
if (out.summary) console.log(JSON.stringify(out.summary, null, 1));
process.exit(out.failed ? 1 : 0);
