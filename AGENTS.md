<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

# AGENTS.md — roles & Next 16 quick reference

This file gives an AI agent (1) the personas to adopt when working on this repo and (2) the
Next.js 16 API deltas it must respect. Project overview is in `CLAUDE.md`; deep docs in `docs/`.

## How to work here (token-efficient loop)

1. Read `CLAUDE.md` + the relevant `docs/*.md`. Don't re-derive what's already written.
2. For Spotify behavior, read `docs/FEATURES.md` (algorithms) before touching `src/lib/spotify/`.
3. Implement the smallest change that satisfies the task. Keep domain logic pure.
4. While working, run the type check (`npx tsc --noEmit`) and the tests the change touches. Before a push to main,
   run `npm run build`, `npm run lint` and `npm test` once (CLAUDE.md, Build / run).
5. Update `docs/ROADMAP.md` status when you finish a backlog item.

## Roles to adopt

Switch persona to match the task. Each persona has a different bar.

**Architect** — when adding a feature area or changing structure. Decide where code lives,
keep the service-layer / pure-domain / task-registry boundaries intact, and write the seam
before the implementation. Output: a short plan + file list, then build.

**Implementer** — the default. Write minimal, idiomatic Next 16 + TypeScript. Match existing
style. No speculative abstraction. Every Spotify call through `src/lib/spotify/`.

**Reviewer** — before declaring done. Check: does each changed line trace to the task? Is the
access token ever exposed client-side? Are paginated calls actually paginated? Is 429 handled?
Are `params`/`cookies()` awaited (Next 16)? Does the build pass?

**Designer** — when touching UI. Stay on the dark amber palette (`docs/CONVENTIONS.md`;
deliberately not a Spotify look-alike, per Spotify's Developer Policy), reuse shadcn primitives, keep it light and uncluttered. No new color tokens without reason.

## Next.js 16 deltas (must heed)

- `params`, `searchParams` are **Promises**: `const { id } = await params`.
- `cookies()`, `headers()` are **async**: `const c = await cookies()`.
- Route handler signature: `export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> })`.
- `fetch` is **not cached by default**. We don't enable Cache Components. Spotify reads are fresh per request; the store's heavy reads go through `userCache` (`src/lib/user-cache.ts`, the only `unstable_cache` caller), keyed on the uid, the store epoch and a write marker (`meta.write_seq` for the day reads, the day strip and the playlist grid; the slow marker `meta.slow_seq_pub`, a copy of write_seq published at most every 10 min, for the all-time list and the history index; `meta.library_seq` for the library index), so a write changes the key, up to 10 min late on the slow marker, and the library index's key moves only on a library write (the playlist list, a playlist's tracks or their order, a re-page's refresh of a track's fields, Liked Songs; db.ts:787-789), so an in-place edit of a track's name, artist, album or art reaches it up to ~72h late for a visitor who opens Home every UTC day and 24 h later for each day away, through the entry's 24 h `revalidate`, one stale serve after it lapses (again at each later read until a refresh succeeds) and the browser's UTC-day ETag (db.ts, the comments above `playsByDayFrozen` and the slow marker).
- Middleware → **Proxy** (`src/proxy.ts`). We don't use it as a gate — each page gates itself with `requirePageUser()` before its first read; the `(app)` layout gates too, but a layout is not a gate (it renders in parallel with its page; CLAUDE.md, docs/SECURITY.md). Host canonicalization (`localhost` → `127.0.0.1`) is client-side via an inline script in the root layout (a server redirect loops — Next normalizes the two hosts to one origin). Its one job (lane 72729): /usage and /admin/* for anyone whose cookie does not name OWNER_UID are rewritten to the global 404, so a friend cannot tell those pages exist; it decodes the cookie only and the pages still gate.
- Server Actions: `'use server'`, revalidate with `revalidatePath`/`revalidateTag` from `next/cache`.
- Generated route types: `PageProps<'/route'>`, `LayoutProps<'/route'>`, `RouteContext<'/route'>` are global after `next typegen`/build; no import.
