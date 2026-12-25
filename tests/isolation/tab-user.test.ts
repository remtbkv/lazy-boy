// A tab opened as A, in a browser since signed in as B, never acts as B (lane 0780, src/lib/tab-user.ts).
// Two real accounts, the real Auth.js cookies, one shared browser; local files and a scripted Spotify only.
//   1. The census: every server action (server-actions.ts: any file under src, or one function) and every route handler that takes a write method is on one of the
//      lists below, and each on TAB calls the shared gate. A new one on no list fails.
//   2. One case per class: the call B's own page makes acts, and the same call from A's old page does
//      nothing of B's: no Spotify call, no changed row, and the answer that reloads the tab.
import "../lane71762-env";
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("next/headers", async () => (await import("../lane71762-world")).nextHeadersMock());
vi.mock("next/server", async (orig) => (await import("../lane71762-world")).nextServerMock(await orig()));

import { logoutForm } from "../page-user";
import { exportsOf, inlineActions, isActionModule, ROOT, sourceFiles } from "./server-actions";
import { OTHER_USER_HEADER, OTHER_USER_LINE, pageUserHeader } from "@/lib/user-storage";
import { appQuery, Browser, dbQuery, enrollAll, flushAfter, installFetch, request, run, signIn, spotify, type World } from "../lane71762-world";

const APP = "src/app/(app)";

// ── 1. The census ────────────────────────────────────────────────────────────────────────
/** Changes something for the signed-in user: refused unless the page is theirs. */
const TAB = new Set([
  ...[
    "mergeAction", "startCleanAction", "saveQueueAction", "subtractPreviewAction", "saveCompareDiffAction", // new playlists, B's index
    "addToQueueAction", "playTrackAction", "playFromPlaylistAction", "playerSetPlayingAction", "playPlaylistTrackAction", "resumePlaylistAction", // B's player
    "saveToLikedAction", "removeFromPlaylistAction", // B's library
    "trackMenuAction", // a read, whose answer the actions above are then called with
  ].map((a) => `${APP}/actions.ts: ${a}`),
  `${APP}/admin/requests/actions.ts: decideRequestAction`,
  `${APP}/admin/requests/actions.ts: joinLinkAction`,
  "src/app/api/sync/route.ts: POST",
  "src/app/api/playlists/sync/route.ts: POST",
  "src/app/api/playlists/[id]/tracks/route.ts: POST",
]);
/** Checked another way, or changes nothing for the signed-in user. */
const OTHER: Record<string, string> = {
  [`${APP}/actions.ts: login`]: "starts a sign-in: whoever asks becomes the browser's user",
  [`${APP}/actions.ts: logout`]: "its form posts the page's uid; refused with STALE_TAB (class below)",
  [`${APP}/actions.ts: disconnectAction`]: "its form posts the page's uid; refused with STALE_TAB (lane 72756 F1; class below)",
  ...Object.fromEntries(
    ["dockDataAction", "dayTracksAction", "dailyStatsAction", "allTimePlaysAction", "refreshHistoryAction", "searchPlaysAction"].map((a) => [
      `${APP}/history-actions.ts: ${a}`,
      "reads the signed-in user's own store and writes nothing",
    ]),
  ),
  "src/app/api/metrics/route.ts: POST": "the body names the page's user; a batch of someone else's is dropped (class below)",
  "src/app/api/auth/[...nextauth]/route.ts: POST": "Auth.js: signing in and out",
  "src/app/api/join/route.ts: POST": "before there is an account: the signed request cookie",
  "src/app/api/admin/requests/[id]/route.ts: POST": "APPROVER_SECRET, no session",
  "src/app/api/cron/lease/route.ts: POST": "TICK_SECRET, no session",
  "src/app/api/cron/probe/route.ts: POST": "CRON_SECRET, no session",
};
/** The Friends actions check their page on branch ui/72740-friends, which merges after this. */
const friendsAction = (id: string) => id.startsWith(`${APP}/friends/actions.ts: `);

function entries(): Map<string, string> {
  const out = new Map<string, string>();
  for (const rel of sourceFiles()) {
    const text = readFileSync(path.join(ROOT, rel), "utf8");
    // Two of one name in a file stay two entries: the second is on no list.
    const add = (name: string, body: string) => {
      let id = `${rel}: ${name}`;
      while (out.has(id)) id += "'";
      out.set(id, body);
    };
    const isRoute = path.basename(rel) === "route.ts" && rel.startsWith("src/app/");
    if (isRoute || isActionModule(rel, text)) {
      for (const [name, body] of exportsOf(rel, text)) if (!isRoute || /^(POST|PUT|PATCH|DELETE|\*)$/.test(name)) add(name, body);
    }
    for (const [name, body] of inlineActions(rel, text)) add(name, body);
  }
  return out;
}

describe("every action and changing route is checked, or says why not", () => {
  const all = entries();
  it("finds them, and each is on one list", () => {
    expect(all.size).toBeGreaterThan(30);
    expect([...all.keys()].filter((id) => !TAB.has(id) && !(id in OTHER) && !friendsAction(id))).toEqual([]);
    expect([...TAB, ...Object.keys(OTHER)].filter((id) => !all.has(id)), "listed, but gone").toEqual([]);
  });
  it("the finder reads a directive as Next does: under comments and other directives, and inside a function", () => {
    const found = (text: string) => [isActionModule("x.tsx", text) ? exportsOf("x.tsx", text).map(([n]) => n) : [], inlineActions("x.tsx", text).map(([n]) => n)];
    expect(found(`// A note.\n/* two */ "use strict";\n"use server";\nexport default async function () {}\nexport const a = async () => {};\nexport { b, type T } from "./b";\nexport * from "./c";`)).toEqual([["default", "a", "b", "*"], []]);
    expect(found(`"use client";\nconst say = "use server";\n// "use server"\nexport async function a() {}`)).toEqual([[], []]);
    expect(found(`export function X() {\n  const save = async () => { "use server"; };\n  return <form action={async () => { "use server"; }}>{save.name}</form>;\n}\nexport const o = { async m() { "use server"; }, f: function () { return "use server"; } };`)).toEqual([[], ["save", "anonymous", "m"]]);
  });
  it("each one on TAB passes its page's uid to the shared gate", () => {
    const GATE = /requireTabUser\(pageUid\)|requireRouteTabUser\(req\)|return playerControl\(pageUid, /;
    expect([...TAB].filter((id) => !GATE.test(all.get(id) ?? ""))).toEqual([]);
    expect(readFileSync(path.join(ROOT, APP, "actions.ts"), "utf8")).not.toContain("requireActionUser(");
  });
});

// ── 2. The classes ───────────────────────────────────────────────────────────────────────
let w: World;
const SHARED = new Browser("SHARED");
type Actions = typeof import("@/app/(app)/actions");
const actions = () => import("@/app/(app)/actions");

/** Every row of B's database and of the app database, less the logs' own clocks. */
async function rows(): Promise<string> {
  const out: string[] = [];
  const db = `lb-u-${w.uid.F2}`;
  for (const t of await dbQuery(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")) {
    out.push(`${t.name}: ${JSON.stringify(await dbQuery(db, `SELECT * FROM "${t.name}"`))}`);
  }
  for (const t of ["users", "user_tokens", "sync_state", "requests"]) out.push(`${t}: ${JSON.stringify(await appQuery(`SELECT * FROM ${t}`))}`);
  return out.join("\n");
}

/** Call an action in the shared browser: its answer, or where it redirected. */
async function call(fn: () => Promise<unknown>): Promise<unknown> {
  let value: unknown;
  const o = await run(SHARED, async () => (value = await fn()));
  return o.kind === "value" ? value : o;
}

beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  installFetch();
  w = await enrollAll();
  expect(await signIn(SHARED, "F1")).not.toMatch(/error=/);
  expect(await signIn(SHARED, "F2")).not.toMatch(/error=/);
  // Clean waits for the library's first full scan (lane 71740 A7).
  const { forUserAt } = await import("@/lib/db");
  const { mintUid } = await import("@/lib/identity");
  await forUserAt(mintUid(w.uid.F2), `lb-u-${w.uid.F2}`).setLibrarySyncedAt();
}, 120_000);

const ID = "0000000000000000000001";
const URI = `spotify:track:${ID}`;
const STALE = { ok: false, error: OTHER_USER_LINE, stale: true };

const CLASSES: [string, (a: Actions, uid: string) => Promise<unknown>][] = [
  ["a new playlist: Merge", (a, u) => a.mergeAction(u, [ID, `${ID}x`])],
  ["a new playlist and a background task: Clean", (a, u) => a.startCleanAction(u, ID, false)],
  ["a new playlist, and the queue walked: Save queue", (a, u) => a.saveQueueAction(u)],
  ["the index Subtract fills", (a, u) => a.subtractPreviewAction(u, ID, [{ id: `${ID}x`, name: "x" }])],
  ["a new playlist: Save diff", (a, u) => a.saveCompareDiffAction(u, "diff", [URI])],
  ["the queue: one song added", (a, u) => a.addToQueueAction(u, URI)],
  ["the player: Play", (a, u) => a.playTrackAction(u, URI)],
  ["the player: Play from a playlist", (a, u) => a.playFromPlaylistAction(u, ID, URI)],
  ["the player: pause", (a, u) => a.playerSetPlayingAction(u, false)],
  ["the player: a playlist's row", (a, u) => a.playPlaylistTrackAction(u, ID, URI)],
  ["the player: Resume", (a, u) => a.resumePlaylistAction(u, ID)],
  ["the library: a song liked", (a, u) => a.saveToLikedAction(u, ID)],
  ["the library: Remove from a playlist", (a, u) => a.removeFromPlaylistAction(u, ID, URI, 0)],
  ["the song menu", (a, u) => a.trackMenuAction(u, "song", "artist")],
];

describe("F1's old tab, in a browser now signed in as F2", () => {
  it.each(CLASSES)("%s: refused, and nothing of F2's moves", async (_name, act) => {
    const before = await rows();
    spotify.calls.length = 0;
    expect(await call(async () => act(await actions(), w.uid.F1))).toEqual(STALE);
    expect(spotify.calls).toEqual([]);
    expect(await rows()).toBe(before);
    // The control: the same call from F2's own page passes the gate.
    expect(await call(async () => act(await actions(), w.uid.F2))).not.toHaveProperty("stale");
    if (_name !== "the song menu") expect(spotify.calls.length, "F2's own call reached Spotify").toBeGreaterThan(0);
    await flushAfter();
  });

  it("a call that names no page is refused as well", async () => {
    for (const none of [undefined, null, "", 0, [w.uid.F2], { uid: w.uid.F2 }]) {
      expect(await call(async () => (await actions()).playTrackAction(none as unknown as string, URI))).toEqual(STALE);
    }
  });

  it("the admin's two actions: Rem's old requests page, refused before the admin check", async () => {
    const mod = await import("@/app/(app)/admin/requests/actions");
    for (const act of [() => mod.decideRequestAction(w.uid.REM, "aaaaaaaaaaaa", "decline"), () => mod.joinLinkAction(w.uid.REM, "aaaaaaaaaaaa")]) {
      expect(await call(act)).toEqual(STALE);
    }
  });

  it.each([
    ["/api/sync", async (r: Request) => (await import("@/app/api/sync/route")).POST(r)],
    ["/api/playlists/sync", async (r: Request) => (await import("@/app/api/playlists/sync/route")).POST(r)],
    [`/api/playlists/${ID}/tracks`, async (r: Request) => (await import("@/app/api/playlists/[id]/tracks/route")).POST(r, { params: Promise.resolve({ id: ID }) })],
  ])("POST %s: 409 with the marker that reloads the tab", async (url, post) => {
    const before = await rows();
    spotify.calls.length = 0;
    for (const headers of [pageUserHeader(w.uid.F1), {}]) {
      const o = await run(SHARED, async () => post(request(url, { method: "POST", headers, body: "{}" })));
      expect(o.kind === "response" && [o.status, o.headers.get(OTHER_USER_HEADER)]).toEqual([409, "1"]);
    }
    expect(spotify.calls).toEqual([]);
    expect(await rows()).toBe(before);
    const own = await run(SHARED, async () => post(request(url, { method: "POST", headers: pageUserHeader(w.uid.F2), body: "{}" })));
    expect(own.kind === "response" && own.status).not.toBe(409);
  });

  it("a playlist opened by a link in the old tab: read neither from F2's store nor with F2's Spotify access, and the tab reloads", async () => {
    const { default: Page } = await import("@/app/(app)/playlists/[id]/page");
    const { OtherUsersTab } = await import("@/components/user-context");
    const open = (from: string | undefined, id = "f1-pl-1") => {
      const tab = SHARED.tab("a link");
      if (from !== undefined) for (const [k, v] of Object.entries(pageUserHeader(from))) tab.extra.set(k, v);
      let shown: { type?: unknown } | undefined;
      return run(tab, async () => (shown = (await Page({ params: Promise.resolve({ id }) })) as { type?: unknown })).then(() => shown?.type);
    };
    const before = await rows();
    for (const from of [w.uid.F1, ""]) {
      spotify.calls.length = 0;
      expect(await open(from)).toBe(OtherUsersTab);
      expect(spotify.calls).toEqual([]);
      expect(await rows()).toBe(before);
    }
    // The controls: F2's own link, and the page opened by its address, are read and stored.
    for (const from of [w.uid.F2, undefined]) {
      expect(await open(from, "f2-pl-1")).toBe("main");
    }
    expect(spotify.calls.length).toBeGreaterThan(0);
    expect(await rows()).not.toBe(before);
  });

  it("POST /api/metrics: the old page's visit is dropped, F2's own is kept", async () => {
    const { POST } = await import("@/app/api/metrics/route");
    const send = (u: unknown, page: string) =>
      run(SHARED, async () => POST(request("/api/metrics", { method: "POST", body: JSON.stringify({ session: "s", u, events: [{ page, event: "pageview" }] }) })));
    for (const u of [w.uid.F1, undefined, null, "", [w.uid.F2]]) expect((await send(u, "/old")).kind).toBe("response");
    await flushAfter();
    const pages = async () => (await dbQuery("telemetry", "SELECT page FROM client_metrics WHERE page IN ('/old', '/own')")).map((r) => r.page);
    await send(w.uid.F2, "/own");
    await flushAfter();
    await vi.waitFor(async () => expect(await pages()).toEqual(["/own"]));
  });

  it("Disconnect from the old tab, the word typed: nothing of F2's is deleted, and the tab reloads", async () => {
    const before = await rows();
    const form = logoutForm(w.uid.F1);
    form.set("confirm", "disconnect");
    expect(await call(async () => (await actions()).disconnectAction(form))).toEqual(STALE);
    expect(await rows()).toBe(before);
  });

  it("Log out from the old tab: F2 stays signed in and recorded; F2's own Log out works", async () => {
    const before = await rows();
    expect(await call(async () => (await actions()).logout(logoutForm(w.uid.F1)))).toEqual(STALE);
    expect(await rows()).toBe(before);
    expect(await call(async () => (await actions()).logout(new FormData()))).toEqual(STALE);
    const own = await call(async () => (await actions()).logout(logoutForm(w.uid.F2)));
    expect(own).toMatchObject({ kind: "redirect", to: expect.stringContaining("/signed-out") });
    expect(await appQuery("SELECT uid FROM user_tokens WHERE uid = ?", [w.uid.F2])).toEqual([]);
  });

  it("Log out from the old tab once nobody is signed in still lands on /signed-out", async () => {
    const o = await run(SHARED, async () => (await actions()).logout(logoutForm(w.uid.F1)));
    expect(o).toMatchObject({ kind: "redirect", to: expect.stringContaining("/signed-out") });
  });
});
