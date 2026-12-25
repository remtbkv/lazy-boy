# CONVENTIONS.md

## Theme — dark, amber accent

Goal: a clean dark web UI that does not read as a Spotify product (Developer Policy, Visual
Differentiation, effective Jan 7, 2027: no Spotify-like color scheme). Light on
chrome, content-forward.

Palette (CSS variables in `src/app/globals.css`, mapped to Tailwind/shadcn tokens):

The authed app (everything under `#den-root`, `src/app/(app)/layout.tsx`) overrides the
neutrals in `src/app/(app)/den.css` (Rem's cool-neutral "ink" pick): background `#0b0b0e`,
card `#15151a`, popover `#1b1b21`, muted and border `#232329`, foreground `#ececf1`,
muted-foreground `#a0a0aa`, plus `--bamboo` `#9aa3b2` for selection marks. The values below
are globals.css's, which the login and legal pages use; the amber primary, ring and radius are
the same in both.

| Token              | Value      | Use                                  |
|--------------------|------------|--------------------------------------|
| `--background`     | `#0a0a0c`  | app background (near-black)          |
| `--card`           | `#16161a`  | cards, panels                        |
| `--popover`        | `#1c1c22`  | dropdowns, dialogs                   |
| `--muted`          | `#26262d`  | subtle surfaces                      |
| `--foreground`     | `#ededed`  | primary text                         |
| `--muted-fore...`  | `#a1a1aa`  | secondary text                       |
| `--primary`        | `#f0a63c`  | amber accent — small marks, no fills |
| `--primary-fore..` | `#0a0a0c`  | text on the accent                   |
| `--border`         | `#26262d`  | hairlines                            |
| `--ring`           | `#f0a63c`  | focus ring                           |
| radius             | `0.75rem`  | rounded, modern                      |

- The accent is for **active state and small marks only** (focus rings, the playing song, the sort
  menu's check) — don't flood the UI with it. It is never a button's fill: the one main action is
  `Button`'s default variant, off-white `#fafafa` since d340d951, and the rest are outline or ghost
  (Rem, Dec 24, 2026; until then this line gave the accent to primary CTAs).
- Prefer neutral surfaces + one accent per view.
- **Controls are the den skin's.** `src/components/ui/` keeps a few shadcn-style primitives on
  Base UI, not Radix (GOTCHAS.md): `Button` (the sign-in, sign-up, error, Disconnect and admin
  screens, the header, `sort-menu`, the Friends forms), `DropdownMenu` (the header's menu, `sort-menu`),
  `Skeleton` (the loading shells), `Avatar`, `Badge` and the sonner `Toaster`. The rest of the
  signed-in app styles native elements with Tailwind classes and den.css: plain `<button>`s on
  Home's dock and day cards, the search pill, the now-playing bar and the track rows; native
  `<input>`s (Base UI's controlled inputs do not work here, GOTCHAS.md); and Home's dock sheets
  are their own `role="dialog"` surface (`dock.tsx`, den.css "The dock's motion"), not a shadcn
  Dialog. A new control matches the controls beside it.
- **Tap targets are at least 44px** on a phone (iOS's guideline too), and what hover reveals on
  desktop stays reachable on touch. docs/design/AUDIT_v2.md F2 lists the phone controls still
  under it.
  A control drawn smaller keeps its look and takes `tap44` (den.css, phones only; the control must be
  positioned): it hears taps over 44 px around its center (lane 72776).
- **No chip-pills:** no rows of rounded pill buttons (evenly spaced icon+label chips) that wrap
  into ragged rows on a phone.
- **No uniform gray cards.** The app should read as designed, not as the default dark-shadcn
  look: "uniform gray cards, evenly spaced icon+label chips, one font at one weight,
  decoration-free sameness".
- These three rules come from the July 2026 /draft brief (mission 1, mission 2 and Rem's
  standing taste), moved here when docs/DRAFT_BRIEF.md was deleted (70525-1, Dec 2026); the
  design audits in docs/design/ cite them.
- **Selection vs hover (cards):** a selected card gets a subtle fill (`bg-white/[0.05]`) and a
  bamboo-tinted border; hover changes the border only (`color-mix` of border and
  muted-foreground), no fill (day strip, all-time card: `home/day-cards.tsx`). **Rows** follow
  den.css's `.den-rowstate`: a 7% white wash on hover, 16% while selected (Rem, 2026-08-16),
  so the row a context menu acts on stays marked.
- **Motion comes from the press.** A surface an action opens (Home's dock: the action sheet,
  the Save-queue bubble, the "Tidying up…" pill) grows out of the control that was pressed and
  shrinks back into it, on transform and opacity only, with one duration and easing
  (`--dock-dur`, `--dock-ease` in den.css). It unmounts when its exit transition ends
  (`exitDone`, lib/dock-motion.ts), never on a timer, and its result toast follows the exit.
  Press states change instantly (no color fades). Reduced motion keeps the fade alone.
  `tests/dock-motion.test.ts` fails on any other animated property in the dock.
- **Images load over a steady skeleton, then fade in** (`PlaylistThumb`): a reserved
  aspect-square box with a subtle pulse, the image fading in on decode — so covers arriving at
  different times read as a smooth fill, never a broken grid, and the layout never shifts.
  **Eager-load + high-priority the first view** (e.g. the grid's first ~8 covers); lazy-load
  the rest so mobile/cellular doesn't fetch everything up front. Cover URLs are stored in the
  DB and refreshed on library sync.

## Code style

- TypeScript strict. No `any` in the service/domain layers; use the types in
  `src/lib/spotify/types.ts`.
- Server Components by default. Add `'use client'` only for interactivity (forms, polling).
- Server mutations: server actions live in `src/app/(app)/actions.ts` (`'use server'` at top,
  results typed `ActionResult`, and a catch whose `try` can throw one of Next's control-flow
  errors (a gate, `getSpotify`, anything that redirects) calls `unstable_rethrow` before mapping
  the error to a result, directly or through `fail()`; GOTCHAS.md); Home's history reads and
  its sync are in `history-actions.ts`. A new action goes in one of these unless its feature
  grows its own file.
- Names: `camelCase` functions/vars, `PascalCase` components/types; every file is `kebab-case`
  (`playlist-thumb.tsx` exports `PlaylistThumb`), except Python test modules, which are
  `test_*.py` so `python3 -m unittest discover` can import them (ops/zenbook-backup/,
  ops/zenbook-meter/).
- Keep domain logic in `domain.ts` pure — no `fetch`, no React, no `next/*` imports.
- Follow the global CLAUDE.md: simplest thing that works, surgical changes, no speculative
  abstraction.

## Text on screen

- Every string a person can see or hear (text, buttons, placeholders, aria-labels, titles, toasts,
  errors) is a line in `src/lib/copy/<area>.ts` and shows through that module: `home("HM1")`,
  `home("HM46", { date })`, or `rich()` where part of the line is an element.
  `tests/copy-no-stray-text.test.ts` fails on text written in src/app or src/components; the few
  exemptions and their reasons are listed there.
- A label is never reused or renumbered: a new line takes the area's next number. A plural is one
  line per form. One line holds one plain string on one source line, which is what the editor rewrites.
- A test names a line by its label too: `toContain(copy("HM17"))`, with `copy` from `tests/copy-text.ts`, never the words, so a changed
  line breaks no test. `tests/copy-no-quoted-text.test.ts` fails on a test that quotes one; words that
  are test data there, not the app's, go on its list with the reason.
- Rem edits the text at `/dev/wording` under `npm run dev`. Edits are changes to those files, live
  with the next release. A new screen or state gets a view there: an entry in
  `src/app/dev/wording/views.ts` and a scene of the same id in `frame/scenes.tsx`.
- A new area is its module plus an import and one line in `AREAS`, `src/lib/copy/index.ts`. The Friends page
  (ui/72740-friends) joins that way, and its line in the no-stray-text test's exemptions goes then.
- `src/app/dev/wording/frame/pages.tsx` repeats the markup of the pages that read the session or
  the store; `tests/copy-editor.test.ts` fails when a page's lines and its copy's differ.
- Not lines: the "Cleaned: " and "Dupes removed from: " playlist name prefixes
  (`src/lib/clean/names.ts`), since the app finds existing playlists by them.

## Spotify specifics

- Always paginate list endpoints via the client's `getAll` helper — never read only the first
  page.
- Batch playlist writes in chunks of 100 (`addItems`/`replaceItems` do this internally).
- Normalize tracks to `Track` (`{ id, artist, title, uri }`) at the resource boundary; UI and
  domain never touch raw Spotify JSON.
- Dedupe key is `(primary artist, title)`, lowercased — see `domain.keyOf`.

## URL & transient UI state

- **Keep the address bar clean.** Don't encode momentary UI focus (which day to open, which
  song to scroll to and highlight) in query params — it clutters the URL and replays the
  animation on refresh. Reserve real routes/params for shareable state. For transient focus:
  same page → a `window` CustomEvent (e.g. `clean-progress.ts` dispatches `clean:active`);
  across routes → `sessionStorage`, consumed once on arrival. Both leave the URL untouched
  and skip replay on refresh by nature, and behave the same on mobile and desktop.

## Errors

- The client throws `SpotifyError { status, message }`. Actions catch and return a typed
  `{ ok: false, error }` to the UI; pages can show a toast/inline message.
- A `session.error === "RefreshAccessTokenError"` means re-login — the session gate refuses it
  (`session-gate.ts`, marked `deadGrant`), and `requirePageUser()` (each page, and the `(app)` layout)
  redirects it to `/reconnect`, which says what happened before the sign-in; a request with no session (or
  one without a uid) goes to `/login`.

---

**Related:** [ARCHITECTURE](ARCHITECTURE.md) (the layering these rules enforce) ·
[FEATURES](FEATURES.md) (the `domain.keyOf` dedupe identity) · [GOTCHAS](GOTCHAS.md).
