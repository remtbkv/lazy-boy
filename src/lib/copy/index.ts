// Every area's module, for the wording editor (/dev/wording) and the tests that hold the format.
// App code imports its area's module, not this one, so a page ships only the text it shows.
// A new area: add its module beside these and one line here. `file` is its name in this folder.
import type { Say } from "./core";
import { account } from "./account";
import { admin } from "./admin";
import { auth } from "./auth";
import { compare } from "./compare";
import { errors } from "./errors";
import { home } from "./home";
import { legal } from "./legal";
import { playlist } from "./playlist";
import { playlists } from "./playlists";
import { shell } from "./shell";
import { signup } from "./signup";

export type Area = { file: string; title: string; say: Say };

export const AREAS: Area[] = [
  { file: "home", title: "Home", say: home },
  { file: "compare", title: "Subtract", say: compare },
  { file: "playlists", title: "Playlists", say: playlists },
  { file: "playlist", title: "One playlist", say: playlist },
  { file: "shell", title: "Header, menus and times", say: shell },
  { file: "auth", title: "Sign in", say: auth },
  { file: "signup", title: "Asking to join", say: signup },
  { file: "account", title: "Log out and disconnect", say: account },
  { file: "admin", title: "Join requests (Rem)", say: admin },
  { file: "errors", title: "Errors", say: errors },
  { file: "legal", title: "Privacy and terms", say: legal },
];
