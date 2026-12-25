// The optimistic play handoff: the moment a song leaves the now-playing bar, it appears
// in today's list — same React update, no waiting for the sync round trip. These are the
// pure merge rules, kept import-free so a plain node run can known-answer test them.
//
// A provisional play is created client-side from the bar's own state (the client watched
// the song play; nothing about that needs a server). It is reconciled against server rows
// when a refresh lands: confirmed (the song's today count rose above basePlays (see
// Provisional)) → the server row wins; unconfirmed → the
// provisional is RE-APPLIED until it expires, so a sync that hasn't caught the play yet
// can't make the row flicker out. Callers mint only what handoff.ts judgeHandoff passes: the
// song CURRENT for at least 40% of its length (the store's skip rule; 30 s when the length is
// unknown), so a skip never gets a provisional row. A run within 1.5 s of that bar mints a
// PENDING row the store may rule a skip and never list; the TTL below retracts it.

export type PlayRow = {
  id: string;
  name: string;
  artist: string;
  uri: string;
  album: string | null;
  albumImage: string | null;
  durationMs: number | null;
  plays: number;
  lastPlayed: string;
  firstPlayed: string;
  source: string | null;
  /** Home could not tell this play from the skip bar (its run within ±1.5 s of it,
   *  handoff.ts): shown as pending until the store lists the play or it expires. */
  pending?: boolean;
};

/** `day` = the local day the play was minted for. Reconciliation must not credit it to a
 *  different day's card — a provisional minted at 11:59 PM used to be bumped onto the NEW
 *  day after midnight (wave-2 audit, A3).
 *  `basePlays` = the song's TODAY count in the view at mint time. Confirmation is the
 *  count going up — the one signal that actually means "the sync recorded my play".
 *  It replaced a timestamp grace window (wave-3 independent suite, A1/A2), which leaned on
 *  Spotify's played_at convention. That reasoning assumed a START stamp; real data says
 *  played_at is the play's END (burn lazyboy-review 2026-10-03, C1), and Spotify has
 *  flipped the convention before (web-api#1083). A count baseline holds under either.
 *  `runMs` = how long the song was current (handoff.ts handoffRun), the listened time the mint
 *  added to the day's card; a refresh that re-applies the provisional adds it back with the
 *  count (bumpToday; finding 70144-4). */
export type Provisional = { row: PlayRow; at: number; day: string; basePlays: number; runMs: number };

/** How long an unconfirmed provisional keeps being re-applied before it is presumed a
 *  play Spotify never recorded. Since Phase 3 the tab no longer harvests: a play reaches the
 *  store when a tick lists it (end to stored p50 72 s, p95 300 s, max 644 s; multi-user PLAN
 *  §7.4) and the screen at Home's next refresh, up to one sync interval (2 min) later. Five
 *  minutes dropped a p95 play from the list and brought it back one refresh later; ten cover
 *  the p95 and the refresh (NOW_PLAYING_2S §3, lane 72713). A pending row the store never
 *  lists now stays up to ten minutes. */
export const PROVISIONAL_TTL_MS = 10 * 60 * 1000;

const identity = (name: string, artist: string) =>
  `${artist.toLowerCase()}\n${name.toLowerCase()}`;

/** The song's count in a day's rows: the sum over every row with its identity. Day rows are
 *  grouped per track id, so one song can be two rows (a single and its album version), and a
 *  play can land on either (8040-2). Both `basePlays` at mint and the confirmation read this. */
export function songPlays(
  rows: Pick<PlayRow, "name" | "artist" | "plays">[],
  name: string,
  artist: string,
): number {
  const key = identity(name, artist);
  let n = 0;
  for (const r of rows) if (identity(r.name, r.artist) === key) n += r.plays;
  return n;
}

/** Fold one provisional play into a day's (per-song grouped) rows: an existing row for
 *  the song gains a play and the new timestamp; a new song gets a fresh row. Pure —
 *  returns a new array. */
export function addPlay(rows: PlayRow[], prov: PlayRow): PlayRow[] {
  const key = identity(prov.name, prov.artist);
  const at = rows.findIndex((r) => identity(r.name, r.artist) === key);
  if (at < 0) return [prov, ...rows];
  const merged = [...rows];
  merged[at] = {
    ...merged[at],
    plays: merged[at].plays + 1,
    // Newest-wins: unconditionally taking the provisional's stamp could move a row's
    // timestamp BACKWARDS when the server row is already newer (the day list sorts on it).
    lastPlayed:
      Date.parse(prov.lastPlayed) >= Date.parse(merged[at].lastPlayed)
        ? prov.lastPlayed
        : merged[at].lastPlayed,
    source: prov.source ?? merged[at].source,
    // A pending play joins an existing row undimmed: the row is the song's whole day, and
    // dimming it greyed out plays the store had already listed (review 0156 L-d). A row that is
    // itself pending stays so through the spread above.
  };
  return merged;
}

/** Merge server truth with the still-unconfirmed provisionals, and prune the confirmed
 *  or expired ones from `provs` (returned second — the caller keeps that list). A
 *  provisional is confirmed when the server's TODAY rows for the song (songPlays) show MORE plays
 *  than it had when the provisional was minted (`basePlays`) — the count going up is
 *  the direct signal "the sync recorded my play". A repeat play can't be swallowed by
 *  the previous play (that one was already in basePlays), and no timestamp arithmetic
 *  is involved (see the Provisional docstring for why time windows were unsound).
 *  A PENDING provisional is the one play the store may never list (:12-13), which the count
 *  alone cannot tell from the song's other plays: two rules below keep it from holding the
 *  song's count one play high after its TTL (finding 70912-2). The returned provisionals carry
 *  the baselines those rules set, so the caller's next reconcile starts from them. */
export function reconcilePlays(
  serverRows: PlayRow[],
  provs: Provisional[],
  now: number,
): { rows: PlayRow[]; remaining: Provisional[] } {
  // Rule 1. An expired PENDING provisional is presumed a play Spotify never recorded (the TTL's
  // premise, PROVISIONAL_TTL_MS at :46-48), yet every provisional of the song minted on top of it
  // counted it in its basePlays: lower each of those by one per such expiry. Only pending ones:
  // an expired real play is often one the store listed while no refresh ran (a hidden tab), and
  // lowering the next play's baseline for it confirmed that play before the store listed it.
  const expiredPending = new Map<string, number[]>();
  for (const p of provs) {
    if (now - p.at <= PROVISIONAL_TTL_MS || !p.row.pending) continue;
    const key = identity(p.row.name, p.row.artist);
    expiredPending.set(key, [...(expiredPending.get(key) ?? []), p.basePlays]);
  }
  const live: { p: Provisional; key: string; base: number; keep: boolean }[] = [];
  for (const p of provs) {
    if (now - p.at > PROVISIONAL_TTL_MS) continue; // expired: presumed never recorded
    const key = identity(p.row.name, p.row.artist);
    // "Minted on top of it" is a higher baseline, not a later place in `provs`: rule 2 moves a
    // pending provisional's baseline past the ones after it.
    const below = (expiredPending.get(key) ?? []).filter((b) => b < p.basePlays).length;
    const base = p.basePlays - below;
    live.push({ p, key, base, keep: songPlays(serverRows, p.row.name, p.row.artist) <= base });
  }
  // Rule 2. A count rise confirms a real provisional of the song before a pending one: a pending
  // provisional the count confirms while a real one stays unconfirmed is kept instead of that
  // real one, and takes its baseline. Otherwise the real play's listing confirmed the pending
  // row, the real row stayed on screen until its own TTL, and the TTL never retracted the
  // pending row the store did not list.
  for (const a of live) {
    if (a.keep || !a.p.row.pending) continue;
    let real: (typeof live)[number] | undefined;
    for (const b of live)
      if (b.key === a.key && b.keep && !b.p.row.pending && (!real || b.base < real.base)) real = b;
    if (!real) continue;
    real.keep = false;
    a.keep = true;
    a.base = real.base;
  }
  const remaining: Provisional[] = [];
  let rows = serverRows;
  for (const s of live) {
    if (!s.keep) continue;
    const q = s.base === s.p.basePlays ? s.p : { ...s.p, basePlays: s.base };
    rows = addPlay(rows, q.row);
    remaining.push(q);
  }
  return { rows, remaining };
}

/** The rows a new provisional lands on and its `basePlays`, counted from the server's last answer
 *  (Rem, Dec 23, 2026, call 21 A; finding 70912-1). The screen can be behind the server: a play
 *  that ended while Home showed a search or an earlier day was never minted, and the refresh then
 *  patched it into the history payload but not into today's rows on screen. A baseline read off
 *  the screen alone was one short, so the server's listing of that play confirmed the new
 *  provisional and the song showed 3, not 4, until a later sync. `server` is today's rows out of
 *  the payload (null before it lands); reconciled with today's live provisionals it is the
 *  server's answer plus the plays this tab watched that it has not listed. When that counts the
 *  song higher than the screen does, the mint starts from it; otherwise from the screen, which
 *  is then at least as new. Pure. */
export function mintBase<R extends PlayRow>(
  screen: R[],
  server: PlayRow[] | null,
  provs: Provisional[],
  name: string,
  artist: string,
  now: number,
): { rows: PlayRow[] | null; basePlays: number } {
  const onScreen = songPlays(screen, name, artist);
  if (!server) return { rows: null, basePlays: onScreen };
  const viewed = reconcilePlays(server, provs, now).rows;
  const fromServer = songPlays(viewed, name, artist);
  return fromServer > onScreen ? { rows: viewed, basePlays: fromServer } : { rows: null, basePlays: onScreen };
}

/** The screen's rows with each song the server counts higher swapped for the server's rows of it, in place (a song
 *  the screen lacks goes at the end); every other song keeps the screen's rows. mintBase's `rows` are the server's
 *  whole day, and the mint used to put the new play on them in place of the screen, so a song the screen counted
 *  higher, from a play this tab watched after the server's answer, lost that play until the next refresh (review of
 *  lane 72720, item 5). Per song, as songPlays counts (one song can be two rows). Pure. */
export function mergeSongsMax(screen: PlayRow[], server: PlayRow[]): PlayRow[] {
  const bySong = new Map<string, PlayRow[]>();
  for (const r of server) {
    const key = identity(r.name, r.artist);
    const list = bySong.get(key);
    if (list) list.push(r);
    else bySong.set(key, [r]);
  }
  const onScreen = new Map<string, number>();
  for (const r of screen) {
    const key = identity(r.name, r.artist);
    onScreen.set(key, (onScreen.get(key) ?? 0) + r.plays);
  }
  const higher = (key: string) => {
    const rows = bySong.get(key);
    return !!rows && rows.reduce((n, r) => n + r.plays, 0) > (onScreen.get(key) ?? 0);
  };
  const out: PlayRow[] = [];
  const placed = new Set<string>();
  for (const r of screen) {
    const key = identity(r.name, r.artist);
    if (!higher(key)) out.push(r);
    else if (!placed.has(key)) {
      placed.add(key);
      out.push(...bySong.get(key)!);
    }
  }
  for (const [key, rows] of bySong) if (!onScreen.has(key) && higher(key)) out.push(...rows);
  return out;
}

/** The day strip with the unconfirmed provisionals on its first card (the provisionals' day):
 *  one play and the provisional's run each, the amounts the mint added. The mint and the
 *  reconciling refresh both go through here, so a refresh that lands before the store lists a
 *  play keeps its listened time as well as its count; the refresh used to re-add the count
 *  alone (finding 70144-4). No cards or no provisionals → the strip as given. Pure. */
export function bumpToday<C extends { plays: number; durationMs: number }>(
  daily: C[],
  provs: Pick<Provisional, "runMs">[],
): C[] {
  if (!daily.length || !provs.length) return daily;
  let runMs = 0;
  for (const p of provs) runMs += p.runMs;
  return [
    { ...daily[0], plays: daily[0].plays + provs.length, durationMs: daily[0].durationMs + runMs },
    ...daily.slice(1),
  ];
}

/** The day strip with a card in front for each day of `provs` newer than its first card: the day's plays Home
 *  watched end before the store listed any (lane 72755; the first song finished each day used to wait for the
 *  sync, minutes, where every later one shows as it ends). A provisional of the first card's day or an older one
 *  is not this function's (bumpToday). `listed`: the opened day's rows the history payload already held at the mint,
 *  which the table shows under the card, so the card counts them too (lane 72760); their listened time is not in
 *  the rows, so each play adds its song's length until the next refresh. Pure. */
export function openDays<C extends { day: string; plays: number; uniqueTracks: number; durationMs: number }>(
  daily: C[],
  provs: Provisional[],
  listed: PlayRow[] = [],
): (C | { day: string; plays: number; uniqueTracks: number; durationMs: number })[] {
  const head = daily[0]?.day ?? "";
  const days = [...new Set(provs.map((p) => p.day))].filter((d) => d > head).sort().reverse();
  const cards = days.map((day) => {
    const of = provs.filter((p) => p.day === day);
    return {
      day,
      plays: listed.reduce((n, r) => n + r.plays, of.length),
      uniqueTracks: new Set([...of.map((p) => p.row), ...listed].map((r) => identity(r.name, r.artist))).size,
      durationMs: listed.reduce((ms, r) => ms + r.plays * (r.durationMs ?? 0), of.reduce((ms, p) => ms + p.runMs, 0)),
    };
  });
  return cards.length ? [...cards, ...daily] : daily;
}
