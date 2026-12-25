// The views the wording editor stacks, in order: what each is called, which area it belongs to (a
// file of lib/copy), how tall its frame is, and the lines its frame does not show, which are
// listed under it: a browser tab's title, a word that shows for a moment, one no screen uses today. frame/scenes.tsx draws each by its id
// (tests/copy-editor.test.ts holds the two lists together).
export type View = {
  id: string;
  /** A module of lib/copy, by file name. */
  area: string;
  title: string;
  /** The frame's height in px, at desktop and phone width. `grow`: as tall as the page itself. */
  height: readonly [desktop: number, phone: number];
  grow?: true;
  /** Lines to list under the view though its frame does not hold them. */
  also?: readonly string[];
};

const PAGE = [760, 720] as const;
const SMALL = [420, 440] as const;
/** Home with room for one row between the days and the search box. */
const SHORT = [580, 540] as const;

export const VIEWS: readonly View[] = [
  { id: "home", area: "home", title: "Home", height: PAGE },
  { id: "home-all-time", area: "home", title: "Home, all time", height: PAGE },
  { id: "home-more-days", area: "home", title: "Home, the end of the row of days", height: SMALL },
  { id: "home-first-visit", area: "home", title: "Home, first visit", height: PAGE },
  { id: "home-status", area: "home", title: "The line under the buttons, every form it takes", height: [360, 420] },
  { id: "home-loading", area: "home", title: "Home, loading", height: PAGE },
  { id: "home-song-menu", area: "home", title: "A song's menu on Home", height: PAGE },
  { id: "home-search", area: "home", title: "Search, a song opened", height: PAGE, also: ["SH10"] },
  { id: "home-search-one", area: "home", title: "Search, a song in a few playlists", height: SHORT },
  { id: "home-search-artists", area: "home", title: "Search artists, one opened", height: PAGE },
  { id: "home-search-many", area: "home", title: "Search, more matches than the list shows", height: PAGE },
  { id: "home-search-none", area: "home", title: "Search, nothing found", height: SHORT },
  { id: "home-search-none-artists", area: "home", title: "Search artists, nothing found", height: SHORT },
  { id: "home-search-none-day", area: "home", title: "Search on one day, nothing found", height: SHORT },
  { id: "home-search-none-day-artists", area: "home", title: "Search artists on one day, nothing found", height: SHORT },
  { id: "home-search-waiting", area: "home", title: "Search, still loading", height: SHORT },
  { id: "home-search-failed", area: "home", title: "Search, no connection", height: SHORT },
  { id: "home-search-no-history", area: "home", title: "Search, play history missing", height: SHORT },
  { id: "resume", area: "home", title: "Resume", height: PAGE },
  { id: "clean", area: "home", title: "Clean", height: PAGE },
  { id: "save-queue", area: "home", title: "Save queue", height: SMALL, also: ["HM6"] },
  { id: "save-queue-saving", area: "home", title: "Save queue, saving", height: SMALL },
  { id: "merge", area: "home", title: "Merge", height: PAGE },
  { id: "merge-working", area: "home", title: "Merge, working", height: PAGE },
  { id: "sheet-loading", area: "home", title: "A sheet, playlists still loading", height: PAGE },
  { id: "sheet-failed", area: "home", title: "A sheet, playlists did not load", height: PAGE },
  { id: "sheet-empty", area: "home", title: "A sheet, no playlists", height: PAGE },
  { id: "home-toasts", area: "home", title: "Messages after an action on Home", height: [1080, 1180], also: ["HM20"] },

  { id: "subtract", area: "compare", title: "Subtract", height: PAGE },
  { id: "subtract-result", area: "compare", title: "Subtract, the answer", height: PAGE, also: ["CP9"] },
  { id: "subtract-nothing", area: "compare", title: "Subtract, nothing left", height: PAGE },
  { id: "subtract-toasts", area: "compare", title: "Messages after Subtract", height: [420, 460] },

  { id: "playlists", area: "playlists", title: "Playlists", height: PAGE },
  { id: "playlists-sort", area: "playlists", title: "Playlists, sort menu", height: SMALL, also: ["SH11", "SH14", "SH16"] },
  { id: "playlists-search", area: "playlists", title: "Playlists, nothing found", height: SMALL },
  { id: "playlists-empty", area: "playlists", title: "Playlists, none yet", height: SMALL },
  { id: "playlists-loading", area: "playlists", title: "Playlists, loading", height: SMALL },

  { id: "playlist", area: "playlist", title: "A playlist", height: PAGE },
  { id: "playlist-paused", area: "playlist", title: "A playlist, its song paused", height: SMALL },
  { id: "playlist-sort", area: "playlist", title: "A playlist, sort menu", height: PAGE },
  { id: "playlist-song-menu", area: "playlist", title: "A song's menu in a playlist", height: PAGE },
  { id: "playlist-unnamed", area: "playlist", title: "A playlist whose name did not load", height: SMALL },
  { id: "playlist-loading", area: "playlist", title: "A playlist, loading", height: SMALL },
  { id: "playlist-not-loaded", area: "playlist", title: "A playlist that did not load", height: [300, 320] },
  { id: "playlist-no-songs", area: "playlist", title: "A playlist whose songs did not load", height: SMALL },
  { id: "playlist-forbidden", area: "playlist", title: "Someone else's playlist", height: [300, 320] },
  { id: "playlist-toasts", area: "playlist", title: "Messages after Remove from playlist", height: [380, 440] },

  { id: "account-menu", area: "shell", title: "The header and its menu", height: SMALL, also: ["SH2", "SH8"] },
  { id: "tidying", area: "shell", title: "After a Clean, still tidying", height: SMALL },
  { id: "menu-toasts", area: "shell", title: "Messages from a song's menu", height: [1080, 1140] },
  { id: "tidy-toasts", area: "shell", title: "Messages after the tidying", height: [260, 300] },

  { id: "login", area: "auth", title: "Sign in", height: PAGE },
  { id: "login-failed", area: "auth", title: "Sign in, after it failed", height: PAGE },
  { id: "login-errors", area: "auth", title: "Every reason a sign-in fails", height: [600, 700], grow: true },

  { id: "signup-form", area: "signup", title: "Asking to join", height: PAGE },
  { id: "signup-errors", area: "signup", title: "Every reason a request is refused", height: [480, 560], grow: true },
  { id: "signup-sent", area: "signup", title: "Request sent", height: SMALL },
  { id: "signup-declined", area: "signup", title: "Request declined", height: SMALL },
  { id: "signup-approved", area: "signup", title: "Approved", height: SMALL },
  { id: "signup-mismatch", area: "signup", title: "Approved, and Spotify refused the account", height: PAGE },

  { id: "signed-out", area: "account", title: "Logged out", height: SMALL },
  { id: "reconnect", area: "account", title: "Spotify needs a new sign-in", height: SMALL },
  { id: "reconnect-unknown", area: "account", title: "The same, with no time known", height: SMALL },
  { id: "disconnect", area: "account", title: "Disconnect", height: [560, 600] },
  { id: "disconnect-rem", area: "account", title: "Disconnect, for Rem", height: [300, 320] },
  { id: "disconnect-errors", area: "account", title: "When Disconnect or the download fails", height: [420, 480], grow: true, also: ["AC14"] },
  { id: "disconnected", area: "account", title: "Disconnected", height: SMALL },

  { id: "requests", area: "admin", title: "Requests to join", height: [480, 540], grow: true, also: ["AD9"] },
  { id: "requests-link", area: "admin", title: "After copying a link", height: [480, 560], grow: true },
  { id: "requests-link-refused", area: "admin", title: "When the browser refuses to copy the link", height: [480, 600], grow: true },
  { id: "requests-none", area: "admin", title: "No requests", height: [300, 320] },
  { id: "requests-errors", area: "admin", title: "When a decision fails", height: [420, 460], grow: true },

  { id: "error-page", area: "errors", title: "A page that failed", height: SMALL, also: ["ER6", "ER7"] },
  { id: "error-expired", area: "errors", title: "A page that failed, signed out", height: SMALL },
  { id: "not-found", area: "errors", title: "Nothing at this address, inside the app", height: [300, 320] },
  { id: "error-toasts-player", area: "errors", title: "Messages when playing fails", height: [980, 1040] },
  { id: "error-toasts-library", area: "errors", title: "Messages when saving fails", height: [1000, 1160] },

  { id: "privacy", area: "legal", title: "Privacy", height: PAGE, grow: true, also: ["LG43"] },
  { id: "terms", area: "legal", title: "Terms", height: PAGE, grow: true, also: ["LG56"] },
];
