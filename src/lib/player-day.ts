// The player bucket's daily reading (lane 71750, 71735 row 8; PLAN §7.1, §13.1). Spotify has never
// answered the player endpoints with a 429, so their limit is unknown; the gate on each friend is
// the volume the app has already run without one. The daily chores read yesterday's api_log (UTC)
// into a PlayerDay, and a day whose player calls pass the highest such day so far raises one
// `player-day` event, which the hourly health check reports once. Pure; known answers in
// tests/lane71750-player-day.test.ts.

/** The busiest player day the app ran without a 429: 1,336 calls on Oct 13 (PLAN §7.1, measured
 *  from deduplicated api_log, Aug 17-Oct 14). The bar starts here and only rises. */
export const PLAYER_DAY_BAR_SEED = 1336;

export type ApiLogRow = { ts: number; path: string; status: number };

export type PlayerDay = {
  /** The UTC date read. */
  day: string;
  /** Every Spotify call that day. */
  calls: number;
  /** The player bucket's (`/me/player*` but recently-played): the probes, now-playing, commands. */
  playerCalls: number;
  /** How many of them Spotify answered 429. */
  player429: number;
  /** The most calls of any kind in one 30 s window [t, t + 30 s): the per-app rate limit's reading. */
  busiest30s: number;
};

/** api_log keeps the path as the client sent it: `/me/player` or a next-page URL's `/v1/...`. */
export function isPlayerPath(path: string): boolean {
  const p = path.replace(/^\/v1(?=\/)/, "");
  return p.startsWith("/me/player") && p !== "/me/player/recently-played";
}

export function summarizeDay(day: string, rows: ApiLogRow[]): PlayerDay {
  const ts = rows.map((r) => r.ts).sort((a, b) => a - b);
  let busiest = 0;
  for (let i = 0, j = 0; i < ts.length; i++) {
    while (j < ts.length && ts[j] < ts[i] + 30_000) j++;
    busiest = Math.max(busiest, j - i);
  }
  const player = rows.filter((r) => isPlayerPath(r.path));
  return {
    day,
    calls: rows.length,
    playerCalls: player.length,
    player429: player.filter((r) => r.status === 429).length,
    busiest30s: busiest,
  };
}

/** Over when the day's player calls pass the bar. A day with no player 429 raises the bar to its
 *  own total; a day with one leaves it, since that volume is not one the app ran clean. */
export function judgeDay(d: PlayerDay, bar: number): { over: boolean; nextBar: number } {
  return { over: d.playerCalls > bar, nextBar: d.player429 === 0 ? Math.max(bar, d.playerCalls) : bar };
}
