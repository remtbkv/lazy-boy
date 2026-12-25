// What each view of the wording editor shows, by the ids in ../views.ts: the app's own components in
// one state, over sample data (data.ts), put there by a scripted hand when the state needs a press
// (stage.ts). Where the app composes a message inside an action, the same lines are put together here.
import { useEffect, type ReactNode } from "react";
import { NavigationPromisesContext, PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { toast as sonner } from "sonner";
import "@/app/(app)/den.css";
import { DenChrome } from "@/app/(app)/chrome";
import AppError from "@/app/(app)/error";
import { queueSavedText } from "@/app/(app)/home/dock";
import { HomeNotices } from "@/app/(app)/home/home-notices";
import HomeLoading from "@/app/(app)/home/loading";
import AppNotFound from "@/app/(app)/not-found";
import PlaylistLoading from "@/app/(app)/playlists/[id]/loading";
import PlaylistsLoading from "@/app/(app)/playlists/loading";
import { PlaylistsGrid } from "@/app/(app)/playlists/playlists-grid";
import LegalLayout from "@/app/(legal)/layout";
import { PrivacyPage } from "@/app/(legal)/privacy/text";
import { TermsPage } from "@/app/(legal)/terms/text";
import { SignupScreen } from "@/app/signup-screens";
import { CleanProgressWatcher } from "@/components/clean-progress";
import { NowPlayingProvider } from "@/components/now-playing-context";
import { Toaster } from "@/components/ui/sonner";
import { UserProvider } from "@/components/user-context";
import { writeCleanActive } from "@/lib/clean-progress";
import { account } from "@/lib/copy/account";
import { admin } from "@/lib/copy/admin";
import { auth } from "@/lib/copy/auth";
import { compare } from "@/lib/copy/compare";
import { errors } from "@/lib/copy/errors";
import { home } from "@/lib/copy/home";
import { playlist } from "@/lib/copy/playlist";
import { shell } from "@/lib/copy/shell";
import { signup } from "@/lib/copy/signup";
import { DISCONNECT_WORD } from "@/lib/disconnect-word";
import { exactTime } from "@/lib/format";
import type { CaptureHealth } from "@/lib/capture-health";
import { runtimeZone } from "@/lib/play-day";
import { reconnectLine } from "@/lib/reconnect-line";
import { leftOutNote, scanNote } from "@/lib/toast-notes";
import * as sample from "./data";
import * as pages from "./pages";
import { FAIL, HANG, UID } from "./setup";
import type { Stage } from "./stage";

export type Scene = {
  body: () => ReactNode;
  /** Replies by server action name; HANG never answers, FAIL is a lost connection. */
  actions?: Record<string, unknown>;
  /** Replies by the start of an /api path. A path with none never answers. */
  api?: Record<string, unknown>;
  /** Before the first render: what the browser had stored. */
  before?: () => void;
  /** After it: the presses that open the state. */
  act?: (s: Stage) => Promise<unknown>;
};

const MIN = 60_000;
const HOUR = 60 * MIN;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

const API = {
  "/api/now-playing": { ...sample.playing(), u: UID },
  "/api/search/library": { ...sample.library, u: UID, v: "1" },
  "/api/search/history": { ...sample.history, u: UID, v: "1" },
  "/api/tasks/": { id: "sample", status: "running", processed: 1, total: 4 },
};
const PLAYLIST_NAMES = [0, 1].map((i) => ({ id: `sample${i}`, name: sample.playlists[i].name, uri: "spotify:track:track0" }));
const ACTIONS = {
  dockDataAction: { playlists: sample.playlists, backupPref: false, syncedAt: ago(5 * MIN) },
  dailyStatsAction: sample.daily,
  dayTracksAction: sample.today,
  allTimePlaysAction: sample.today,
  searchPlaysAction: [],
  // No news: Home keeps what it was rendered with.
  refreshHistoryAction: { ok: false },
  linkedFriendsAction: { ok: true, friends: [{ uid: "friend", name: "Ana" }] },
  trackMenuAction: { ok: true, track: sample.track(0), playlists: PLAYLIST_NAMES },
};

/** A signed-in page: the (app) layout's header and providers around it. */
function signedIn(page: () => ReactNode, more: Omit<Scene, "body"> & { path?: string; name?: string } = {}): Scene {
  const { path = "/home", name = "Rem", ...rest } = more;
  return {
    ...rest,
    actions: { ...ACTIONS, ...rest.actions },
    api: { ...API, ...rest.api },
    body: () => (
      // usePathname reads the first, and under `next dev` the second before it.
      <PathnameContext.Provider value={path}>
        <NavigationPromisesContext.Provider value={null}>
          <div id="den-root" className="flex min-h-dvh flex-col">
            <UserProvider uid={UID}>
              <NowPlayingProvider>
                <DenChrome name={name} image={sample.playlists[4].image} />
                {page()}
                <CleanProgressWatcher />
              </NowPlayingProvider>
            </UserProvider>
          </div>
        </NavigationPromisesContext.Provider>
      </PathnameContext.Provider>
    ),
  };
}

const onHome = (act?: Scene["act"], more: Omit<Scene, "body" | "act"> = {}) => signedIn(() => <pages.HomePage />, { ...more, act });
const plain = (body: () => ReactNode): Scene => ({ body });

/** The Home search box holds `text`, once the library is in. */
const search = (text: string, artists = false) => async (s: Stage) => {
  await s.find("[data-search-results], tbody");
  await s.wait(500);
  if (artists) await s.click("HM67");
  await s.type("input", text);
  await s.wait(300);
};
/** Open one of the dock's five, then pick these rows. */
const sheet = (button: string, picks: number[] = []) => async (s: Stage) => {
  await s.wait(200);
  await s.click(button);
  await s.find("[role=dialog]");
  for (const p of picks) await s.click("[role=dialog] [aria-pressed]", p);
};
const press = (s: Stage) => s.click("[role=dialog] > div:last-child > button:last-child");
/** Subtract with a base and two others picked; its rows come after the two-button switch. */
const subtract = async (s: Stage) => {
  await sheet("HM9", [2])(s);
  await s.click("[role=dialog] [aria-pressed]", 1);
  for (const p of [3, 5]) await s.click("[role=dialog] [aria-pressed]", p);
};

type Line = [kind: "success" | "error" | "loading", text: string];
/** Messages as the app shows them, all at once and staying put. */
function Messages({ lines }: { lines: Line[] }) {
  useEffect(() => {
    lines.forEach(([kind, text], i) => sonner[kind](text, { id: `wording-${i}`, toasterId: "wording", duration: Infinity }));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once a mount; a new text mounts the view again
  }, []);
  return <Toaster id="wording" position="top-center" expand visibleToasts={40} offset="1rem" mobileOffset="1rem" />;
}
const messages = (lines: () => Line[]) => plain(() => <Messages lines={lines()} />);
const failed = (texts: string[]): Line[] => texts.map((t) => ["error", t]);

/** Sentences that take each other's place on a page, one under the other in the box they get there. */
const inTurn = (lines: () => string[], box = "rounded-md border border-destructive/40 px-3 py-2 text-center text-sm text-destructive") =>
  plain(() => (
    <main className="mx-auto w-full max-w-sm space-y-3 p-6">
      {lines().map((t) => (
        <p key={t} className={box}>
          {t}
        </p>
      ))}
    </main>
  ));

const health = (reason: CaptureHealth["reason"], staleForMs: number | null): CaptureHealth => ({ ok: false, reason, staleForMs });
const onGrid = (grid: Partial<Parameters<typeof PlaylistsGrid>[0]> = {}, act?: Scene["act"]) =>
  signedIn(
    () => (
      <main className="mx-auto w-full max-w-5xl flex-1 px-4 pb-24 pt-7 sm:px-6 sm:pb-24 sm:pt-9">
        <PlaylistsGrid playlists={sample.playlists} owned={16} uniqueSongs={1_204} {...grid} />
      </main>
    ),
    { path: "/playlists", act },
  );
const onPlaylist = (page: () => ReactNode, act?: Scene["act"], api?: Scene["api"]) => signedIn(page, { path: "/playlists/sample2", act, api });
const legal = (page: () => ReactNode) => plain(() => <LegalLayout>{page()}</LegalLayout>);

const NAME = sample.playlists[0].name;
const TITLE = sample.track(0).title;

export const SCENES: Record<string, Scene> = {
  home: onHome(),
  "home-all-time": onHome((s) => s.click("HM45")),
  "home-more-days": onHome(async (s) => {
    const more = await s.find("HM48");
    await s.click(more);
    await s.find("HM47");
    more.parentElement!.scrollLeft = 1e6;
  }),
  "home-first-visit": signedIn(() => <pages.HomePage empty noGreetings />, { api: { "/api/search/library": HANG, "/api/search/history": HANG } }),
  "home-status": signedIn(() => (
    <main className="mx-auto w-full max-w-5xl flex-1 space-y-3 px-4 pt-5 sm:px-6">
      <HomeNotices status={{ health: null, rpCooldownUntil: Date.now() + 12 * MIN }} renderedAt={Date.now()} tz={runtimeZone()} admin={false} />
      {(
        [
          [health("stale", null), false],
          [health("stale", HOUR), false],
          [health("signed out", null), true],
          [health("signed out", 25 * MIN), true],
          [health("stale", null), true],
          [health("stale", 5 * HOUR), true],
          [health("stale", 72 * HOUR), true],
        ] as const
      ).map(([h, rem], i) => (
        <HomeNotices key={i} status={{ health: h, rpCooldownUntil: 0 }} renderedAt={Date.now()} tz={runtimeZone()} admin={rem} />
      ))}
    </main>
  )),
  "home-loading": signedIn(() => <HomeLoading />),
  "home-song-menu": onHome(async (s) => {
    await s.menu("tbody tr");
    await s.find("[data-den-menu]");
  }),
  "home-search": onHome(async (s) => {
    await search("p")(s);
    await s.click("[data-search-results] li button");
  }),
  "home-search-one": onHome(async (s) => {
    await search("postcard")(s);
    await s.click("[data-search-results] li button");
  }),
  "home-search-artists": onHome(async (s) => {
    await search("a", true)(s);
    const rows = await s.until("the artists", () => [...document.querySelectorAll("[data-search-results] li button")]);
    const row = rows.find((r) => r.textContent?.includes("Ana Lune")) ?? rows[0];
    await s.click(row);
  }),
  "home-search-many": onHome(
    async (s) => {
      await search("take")(s);
      const list = (await s.find("[data-search-results]")) as HTMLElement;
      for (let i = 0; i < 40 && Number(list.dataset.rows) < 400; i++) {
        list.scrollTop = list.scrollHeight;
        await s.wait(60);
      }
      await s.wait(100);
      list.scrollTop = list.scrollHeight;
    },
    {
      api: {
        "/api/search/library": {
          ...sample.library,
          tracks: Array.from({ length: 460 }, (_, i) => [`Take ${i + 1}`, "Piano Room", i % 12, 4, [4]]),
          u: UID,
          v: "1",
        },
      },
    },
  ),
  "home-search-none": onHome(search("polka")),
  "home-search-none-artists": onHome(search("polka", true)),
  "home-search-none-day": onHome(async (s) => {
    await search("polka")(s);
    await s.click("SH50");
  }),
  "home-search-none-day-artists": onHome(async (s) => {
    await search("polka", true)(s);
    await s.click("SH50");
  }),
  "home-search-waiting": onHome(search("paper"), {
    api: { "/api/search/library": HANG, "/api/search/history": HANG },
    actions: { searchPlaysAction: HANG },
  }),
  "home-search-failed": onHome(search("paper"), {
    api: { "/api/search/library": HANG, "/api/search/history": HANG },
    actions: { searchPlaysAction: FAIL },
  }),
  "home-search-no-history": onHome(
    search("paper"),
    { api: { "/api/search/history": FAIL } },
  ),
  resume: onHome(sheet("HM1", [1])),
  clean: onHome(sheet("HM3", [0])),
  "save-queue": onHome((s) => s.click("HM5")),
  "save-queue-saving": onHome(
    async (s) => {
      await s.click("HM5");
      await s.click(".dock-pop button");
    },
    { actions: { saveQueueAction: HANG } },
  ),
  merge: onHome(sheet("HM7", [2, 0, 3])),
  "merge-working": onHome(
    async (s) => {
      await sheet("HM7", [2, 0])(s);
      await press(s);
    },
    { actions: { mergeAction: HANG } },
  ),
  "sheet-loading": onHome(sheet("HM1"), { actions: { dockDataAction: HANG } }),
  "sheet-failed": onHome(sheet("HM1"), { actions: { dockDataAction: FAIL } }),
  "sheet-empty": onHome(sheet("HM1"), { actions: { dockDataAction: { playlists: [], backupPref: false, syncedAt: ago(MIN) } } }),
  "home-toasts": messages(() => [
    ["success", home("HM21", { name: NAME })],
    ["success", queueSavedText({ name: errors("ER39", { time: exactTime(ago(0)) }), count: 38 })],
    ["success", queueSavedText({ name: errors("ER39", { time: exactTime(ago(0)) }), count: 50, partial: true })],
    ["success", home("HM24", { count: "1,204", name: `${NAME} + ${sample.playlists[1].name}` })],
    ["success", home("HM24", { count: "310", name: `${NAME} + ${sample.playlists[2].name}` }) + leftOutNote(1)],
    ["success", home("HM25", { name: NAME }) + scanNote(ago(20_000))],
    ["success", home("HM26", { name: NAME, removed: "12", kept: "36" }) + home("HM27", { n: "1" }) + scanNote(ago(12 * MIN))],
    ["success", home("HM26", { name: NAME, removed: "12", kept: "35" }) + home("HM28", { n: "2" }) + leftOutNote(3) + scanNote(ago(4 * HOUR))],
    ["success", home("HM25", { name: sample.playlists[1].name }) + scanNote(ago(30 * HOUR))],
    ["success", home("HM25", { name: sample.playlists[2].name }) + scanNote(ago(80 * HOUR))],
    ["error", home("HM63")],
    ["error", shell("SH42")],
  ]),

  subtract: onHome(subtract),
  "subtract-result": onHome(
    async (s) => {
      await subtract(s);
      await press(s);
      await s.find("CP6");
    },
    { actions: { subtractPreviewAction: { ok: true, kept: sample.tracks.slice(0, 6), overlap: sample.tracks.slice(6, 10) } } },
  ),
  "subtract-nothing": onHome(
    async (s) => {
      await subtract(s);
      await press(s);
      await s.find("CP7");
    },
    { actions: { subtractPreviewAction: { ok: true, kept: [], overlap: sample.tracks.slice(6, 10) } } },
  ),
  "subtract-toasts": messages(() => [
    ["success", compare("CP10", { count: "36", name: compare("CP9", { base: NAME, others: sample.playlists[1].name }) })],
    ...failed([compare("CP11"), compare("CP12", { n: 20 }), compare("CP13"), compare("CP14")]),
  ]),

  playlists: onGrid(),
  "playlists-sort": onGrid({}, async (s) => {
    await s.hover("[data-slot=dropdown-menu-trigger]", 1);
    await s.find("[role=menu]");
  }),
  "playlists-search": onGrid({}, (s) => s.type("input", "polka")),
  "playlists-empty": onGrid({ playlists: [], owned: 0, uniqueSongs: 0 }),
  "playlists-loading": signedIn(() => <PlaylistsLoading />, { path: "/playlists" }),

  playlist: onPlaylist(() => <pages.PlaylistPage />),
  "playlist-paused": onPlaylist(() => <pages.PlaylistPage tracks={sample.oneTwice} />, undefined, { "/api/now-playing": { ...sample.playing(false), u: UID } }),
  "playlist-sort": onPlaylist(
    () => <pages.PlaylistPage />,
    async (s) => {
      await s.hover("[data-slot=dropdown-menu-trigger]", 1);
      await s.find("[role=menu]");
    },
  ),
  "playlist-song-menu": onPlaylist(
    () => <pages.PlaylistPage />,
    async (s) => {
      await s.menu(".den-rowstate", 1);
      await s.find("[data-den-menu]");
    },
  ),
  "playlist-unnamed": onPlaylist(() => <pages.PlaylistPage unnamed />),
  "playlist-loading": onPlaylist(() => <PlaylistLoading />),
  "playlist-not-loaded": onPlaylist(() => <pages.PlaylistPage note={playlist("PD4")} />),
  "playlist-no-songs": onPlaylist(() => <pages.PlaylistPage failed={playlist("PD5")} />),
  "playlist-forbidden": onPlaylist(() => <pages.PlaylistPage note={errors("ER9")} />),
  "playlist-toasts": messages(() => [
    ["loading", shell("SH38")],
    ["success", shell("SH37")],
    ...failed([playlist("PD16"), playlist("PD17"), playlist("PD18")]),
  ]),

  "account-menu": signedIn(() => <pages.HomePage />, {
    name: shell("SH6"),
    act: async (s) => {
      await s.hover("[data-slot=dropdown-menu-trigger]");
      await s.find("SH4");
    },
  }),
  tidying: onHome(undefined, { before: () => writeCleanActive(UID, { taskId: "sample", playlistId: "sample0" }) }),
  "menu-toasts": messages(() => [
    ["loading", shell("SH23", { title: TITLE })],
    ["success", shell("SH22", { title: TITLE })],
    ["loading", shell("SH26", { name: NAME })],
    ["success", shell("SH25", { name: NAME })],
    ["loading", shell("SH29")],
    ["success", shell("SH28")],
    ["loading", shell("SH32")],
    ["success", shell("SH31", { name: "Ana" })],
    ["loading", shell("SH35")],
    ["success", shell("SH34")],
    ["success", shell("SH40")],
    ["error", shell("SH41")],
    ["error", shell("SH42")],
  ]),
  "tidy-toasts": messages(() => [
    ["success", shell("SH18", { name: NAME, added: 1, removed: 2 })],
    ["error", shell("SH19")],
  ]),

  login: plain(() => <pages.LoginPage />),
  "login-failed": plain(() => <pages.LoginPage failed={auth("AU6")} code="Configuration" />),
  "login-errors": inTurn(() => [
    auth("AU6"),
    auth("AU7"),
    auth("AU8"),
    auth("AU9"),
    auth("AU10"),
    auth("AU11"),
    auth("AU12"),
    auth("AU13", { date: "Dec 12, 2026" }),
  ]),

  "signup-form": plain(() => <SignupScreen screen={{ kind: "form", error: "email" }} />),
  "signup-errors": inTurn(() => [signup("T15"), signup("T16"), signup("T17"), signup("T18"), signup("T19"), signup("T20")]),
  "signup-sent": plain(() => <SignupScreen screen={{ kind: "pending" }} />),
  "signup-declined": plain(() => <SignupScreen screen={{ kind: "declined" }} />),
  "signup-approved": plain(() => <SignupScreen screen={{ kind: "approved" }} />),
  "signup-mismatch": plain(() => <SignupScreen screen={{ kind: "mismatch", error: null }} />),

  "signed-out": plain(() => <pages.SignedOutPage />),
  reconnect: plain(() => <pages.ReconnectPage line={reconnectLine(Date.now() - 30 * HOUR, Intl.DateTimeFormat().resolvedOptions().timeZone)} />),
  "reconnect-unknown": plain(() => <pages.ReconnectPage line={reconnectLine(null, 0)} />),
  disconnect: signedIn(() => <pages.DisconnectPage />, { path: "/disconnect" }),
  "disconnect-rem": signedIn(() => <pages.DisconnectPage rem />, { path: "/disconnect" }),
  "disconnect-errors": inTurn(
    () => [account("AC15"), account("AC21"), account("AC22"), account("AC23", { word: DISCONNECT_WORD }), account("AC24"), account("AC25")],
    "text-sm text-destructive",
  ),
  disconnected: plain(() => <pages.DisconnectedPage />),

  requests: signedIn(() => <pages.RequestsPage />, { path: "/admin/requests" }),
  "requests-link": signedIn(() => <pages.RequestsPage />, {
    path: "/admin/requests",
    actions: { joinLinkAction: { ok: true, path: "/join" } },
    before: () => Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => {} }, configurable: true }),
    act: (s) => s.click("AD10"),
  }),
  "requests-link-refused": signedIn(() => <pages.RequestsPage />, {
    path: "/admin/requests",
    actions: { joinLinkAction: { ok: true, path: "/join" } },
    before: () => Object.defineProperty(navigator, "clipboard", { value: { writeText: () => Promise.reject(new Error()) }, configurable: true }),
    act: (s) => s.click("AD10"),
  }),
  "requests-none": signedIn(() => <pages.RequestsPage empty />, { path: "/admin/requests" }),
  "requests-errors": inTurn(
    () => [admin("AD12"), admin("AD13"), admin("AD14"), admin("AD15"), admin("AD16", { state: "declined" }), admin("AD17"), admin("AD18")],
    "text-sm text-destructive",
  ),

  "error-page": signedIn(() => <AppError error={Object.assign(new Error(), { digest: "2841733" })} />, { before: noReload }),
  "error-expired": signedIn(() => <AppError error={new Error(errors("ER16"))} />, { before: noReload }),
  "not-found": signedIn(() => <AppNotFound />),
  "error-toasts-player": messages(() =>
    failed([
      errors("ER19"),
      errors("ER20"),
      errors("ER21"),
      errors("ER22"),
      errors("ER23"),
      errors("ER24"),
      errors("ER25"),
      errors("ER26"),
      errors("ER17"),
      errors("ER18"),
      errors("ER13"),
      errors("ER14"),
      errors("ER15"),
    ]),
  ),
  "error-toasts-library": messages(() =>
    failed([
      errors("ER10"),
      errors("ER11"),
      errors("ER12"),
      errors("ER27"),
      errors("ER28"),
      errors("ER29"),
      errors("ER30"),
      errors("ER31", { n: 20 }),
      errors("ER32"),
      errors("ER33"),
      errors("ER34"),
      errors("ER35"),
      errors("ER36"),
      errors("ER37"),
      errors("ER38"),
      errors("ER16"),
    ]),
  ),

  privacy: legal(() => <PrivacyPage />),
  terms: legal(() => <TermsPage />),
};

/** The error page reloads once every ten minutes before it shows itself; here it just did. */
function noReload() {
  sessionStorage.setItem("app-error-reload-at", String(Date.now()));
}
