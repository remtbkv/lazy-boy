// The made-up library, history and player every view of the wording editor shows. Times are counted
// back from now, so "Today", "3h ago" and the rest all turn up.
import type { DayStats, StoredPlaylist, TrackStats } from "@/lib/db";
import { buildDays, type HistoryPayload } from "@/lib/history-days";
import type { Track } from "@/lib/spotify";

/** A cover: two colors and a circle, drawn here so no picture is fetched. */
const cover = (i: number): string => {
  const hue = (i * 47) % 360;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="hsl(${hue} 45% 32%)"/><circle cx="${20 + ((i * 13) % 26)}" cy="36" r="17" fill="hsl(${(hue + 60) % 360} 60% 62%)"/></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
};

const SONGS: [title: string, artist: string, album: string, seconds: number][] = [
  ["Paper Lanterns", "Ana Lune", "Night Market", 214],
  ["Slow Elevator", "The Ninth Floor", "Lobby Music", 187],
  ["Orange Peel", "Milo Hart", "Kitchen Radio", 163],
  ["Harbor Lights", "Ana Lune", "Night Market", 241],
  ["Second Breakfast", "Milo Hart", "Kitchen Radio", 198],
  ["Left on Maple", "Juniper Vale", "Side Streets", 226],
  ["Good Weather", "Juniper Vale", "Side Streets", 205],
  ["Static Garden", "Cassette Club", "Rewind", 252],
  ["Last Bus Home", "The Ninth Floor", "Lobby Music", 233],
  ["Postcard", "Ana Lune", "Night Market", 176],
  ["Blue Umbrella", "Cassette Club", "Rewind", 219],
  ["Tangerine Sky", "Sol y Mar", "Costa", 208],
];
const NAMES = ["Sunday slow", "Gym", "Late drive", "Dinner with friends", "Focus", "2019 throwbacks"];

const MIN = 60_000;
const DAY = 1440;
export const now = Date.now();
const nowMin = Math.floor(now / MIN);

/** Minutes ago of each play and its song: today, yesterday, a day of one short song, then back to
 *  months. The last three songs were last played days, weeks and months ago, and the last of them once. */
const PLAYS: [ago: number, song: number][] = [];
for (let d = 0; d < 16; d++) {
  const count = d === 0 ? 9 : d === 3 ? 1 : 6 + ((d * 5) % 7);
  for (let i = 0; i < count; i++) PLAYS.push([d * DAY + i * 23 + (d === 0 ? 0 : 90), (i * 5 + d * 3) % 9]);
}
for (let i = 0; i < 14; i++) PLAYS.push([40 * DAY + i * 31, 0]);
PLAYS.push([4 * DAY, 9], [5 * DAY, 9], [17 * DAY, 10], [18 * DAY, 10], [97 * DAY, 11]);
PLAYS.sort((a, b) => a[0] - b[0]);

export const history: HistoryPayload = {
  images: SONGS.map((_, i) => cover(i)),
  albums: SONGS.map((s) => s[2]),
  sources: NAMES,
  tracks: SONGS.map(([t, a, , s], i) => [t, a, i, i, s * 1000]),
  // Every fourth play has no source: a song started from the queue.
  plays: PLAYS.map(([ago, song], i) => [song, nowMin - ago, i % 4 === 1 ? -1 : (song + (i % 2)) % NAMES.length]),
};

const days = buildDays(history);
export const daily: DayStats[] = [...days.rows]
  .map(([day, rows]) => ({
    day,
    plays: rows.reduce((n, r) => n + r.plays, 0),
    uniqueTracks: rows.length,
    durationMs: rows.reduce((n, r) => n + r.plays * (r.durationMs ?? 0), 0),
  }))
  // The day with one play lasted under a minute, for "<1m".
  .map((d) => (d.plays === 1 ? { ...d, durationMs: 20_000 } : d))
  .sort((a, b) => b.day.localeCompare(a.day));
export const today: TrackStats[] = days.rows.get(daily[0].day) ?? [];
export const allTime = { plays: 7_376, durationMs: 1_580 * 3_600_000, since: new Date(now - 200 * DAY * MIN).toISOString() };

/** 24 more songs nobody has played, all by one artist, so an artist's list is long enough for "Show all". */
const EXTRA = Array.from({ length: 24 }, (_, i) => `Study No. ${i + 1}`);
export const library = {
  images: history.images,
  albums: history.albums,
  playlists: NAMES,
  tracks: [
    ...SONGS.map(([t, a], i) => [t, a, i, i, i === 0 ? [0, 1, 2, 3, 4, 5] : i % 5 === 3 ? [] : [i % 6, (i + 2) % 6]]),
    ["Attic Room", "Ana Lune", 3, 0, [1]],
    ...EXTRA.map((t, i) => [t, "Piano Room", i % 12, 4, [4]]),
  ] as [string, string, number, number, number[]][],
};

export const playlists: (StoredPlaylist & { mine: boolean })[] = Array.from({ length: 21 }, (_, i) => ({
  id: `sample${i}`,
  name: NAMES[i] ?? ["Rainy day", "Morning", "Road trip", "Covers", "Live sets", "New finds"][i % 6] + ` ${Math.floor(i / 6)}`,
  ownerId: i % 4 === 3 ? "someone" : "me",
  image: cover(i),
  trackCount: [48, 112, 31, 76, 204, 95][i % 6] + i,
  mine: i % 4 !== 3,
}));

export const track = (i: number): Track => {
  const [title, artist, album, s] = SONGS[i % SONGS.length];
  return { id: `track${i % SONGS.length}`, uri: `spotify:track:track${i % SONGS.length}`, title, artist, album, albumImage: cover(i % SONGS.length), durationMs: s * 1000, addedAt: "2026-06-02T00:00:00Z" };
};
/** A playlist's songs, two of them there twice. */
export const tracks: Track[] = [0, 1, 2, 3, 4, 5, 1, 6, 7, 8, 9, 4].map(track);
/** The same, with one of them there twice. */
export const oneTwice: Track[] = tracks.slice(0, 7);

export const playing = (isPlaying = true) => ({
  playing: { track: { id: "track0", title: SONGS[0][0], artist: SONGS[0][1], albumImage: cover(0) }, isPlaying, progressMs: 61_000, durationMs: 214_000, context: null },
});
