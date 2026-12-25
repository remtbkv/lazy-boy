"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { ExternalLink } from "lucide-react";
import { SortMenu } from "@/components/sort-menu";
import { PlaylistThumb } from "@/components/playlist-thumb";
import { SearchIsland } from "../search-island";
import type { StoredPlaylist } from "@/lib/db";
import { fuzzyFilter } from "@/lib/filter";
import { useTabReset } from "@/lib/tab-reset";
import { spotifyPlaylistUrl } from "@/lib/spotify-brand";
import { playlists as copy } from "@/lib/copy/playlists";
import { shell } from "@/lib/copy/shell";

type Sort = "recents" | "name" | "songs";
const sorts = (): { key: Sort; label: string }[] => [
  { key: "recents", label: copy("PL1") },
  { key: "name", label: copy("PL2") },
  { key: "songs", label: copy("PL3") },
];
// Direction each sort opens in; clicking the active one flips it.
const DEFAULT_DIR: Record<Sort, "asc" | "desc"> = {
  recents: "asc", // native library order; desc reverses it
  name: "asc",
  songs: "desc", // most songs first
};

// The library under the new skin: a stats heading that shares its row with the sort
// control (numbers in foreground, labels muted — same emphasis as the live app), an
// in-flow search, and a responsive art-first grid. Art is never overlaid.
export function PlaylistsGrid({
  playlists,
  owned,
  uniqueSongs,
}: {
  playlists: StoredPlaylist[];
  owned: number;
  uniqueSongs: number;
}) {
  const [query, setQuery] = useState("");
  // Pressing Playlists while already on Playlists clears the filter — same rule as Home's
  // search (tab-reset.ts). The sort is a setting and stays.
  useTabReset("playlists", () => setQuery(""));
  const [sort, setSort] = useState<Sort>("recents");
  const [dir, setDir] = useState<"asc" | "desc">("asc");
  // Picking a key only picks the key — direction is its own control now (no hidden
  // re-click-to-flip). A new key still opens in its natural direction.
  const selectSort = (k: Sort) => {
    if (k === sort) return;
    setSort(k);
    setDir(DEFAULT_DIR[k]);
  };
  const toggleDir = () => setDir((d) => (d === "asc" ? "desc" : "asc"));

  const searching = query.trim().length > 0;
  const filtered = searching ? fuzzyFilter(playlists, query, (p) => p.name) : playlists;
  const shown = useMemo(() => {
    // Under a search, fuzzyFilter's rank, best match first, whatever the sort (Rem's call 22 A,
    // Dec 23, 2026; 70807-2): Recents descending reversed the rank and listed the exact name last.
    if (searching) return filtered;
    // "Recents" is native library order (asc); desc reverses it. Name/Songs sort explicitly.
    if (sort === "recents") return dir === "asc" ? filtered : [...filtered].reverse();
    const f = dir === "asc" ? 1 : -1;
    const arr = [...filtered];
    if (sort === "name") arr.sort((a, b) => f * a.name.localeCompare(b.name));
    else arr.sort((a, b) => f * (a.trackCount - b.trackCount));
    return arr;
  }, [filtered, searching, sort, dir]);

  // One songs number, not two: the app's computed unique-song count (dedupes the same song
  // across playlists), falling back to the raw track-count sum until it's first computed.
  const totalSongs = playlists.reduce((n, p) => n + p.trackCount, 0);
  const songCount = uniqueSongs || totalSongs;

  // One mark, matching Home's: the grid is on screen with the server's library. The whole page
  // arrives in that one payload (tiles, counts, sort), so this is the page's load story — read
  // by the collector in src/lib/metrics-client.ts, shown on /usage. Nothing here reads it back.
  useEffect(() => {
    performance.mark("lb:playlists-rendered");
  }, []);

  return (
    // The top padding: room for the logo row the docked search pill hangs under the header (search-island.tsx).
    <div className="space-y-6 has-[[data-search-logo]]:pt-14">
      {/* No "Playlists" title — the active nav tab already names the page. The stats line is
          the header (numbers foreground, labels muted); the sort sits inline at its right.
          Search moved to the bottom island. */}
      {/* items-end on the phone: the stats stack there, and a top-hung sort control next to a
          multi-line block read as floating (Rem, 2026-08-13). */}
      <div className="flex items-end justify-between gap-3 sm:items-center">
        {/* Locale pinned, not the runtime default: this line is server-rendered and then
            hydrated, and a bare toLocaleString() groups by whatever locale the runtime is in
            (en-US "13,464" on Vercel's Node vs de-DE "13.464" in the browser) — a hydration
            mismatch for anyone outside en-US. */}
        {/* Phone: one stat per row, a small list (Rem, Dec 22: the desktop line wrapped mid-list
            there). Desktop: one row, the stats set apart by space, no separator dots (Rem dislikes
            them). Same 15px as desktop: 17px here read oversized against Home's text (Rem,
            2026-08-13). */}
        <h1 className="flex flex-col gap-0.5 text-[15px] text-muted-foreground sm:flex-row sm:flex-wrap sm:gap-x-5 sm:gap-y-1 sm:text-[0.9375rem]">
          {(
            [
              [playlists.length, copy("PL4")],
              [owned, copy("PL5")],
              [songCount, copy("PL6")],
            ] as const
          ).map(([n, label]) => (
            <span key={label} className="whitespace-nowrap">
              <span className="font-medium text-foreground">{n.toLocaleString("en-US")}</span>{` ${label}`}
            </span>
          ))}
        </h1>
        <div className="shrink-0">
          <SortMenu
            value={sort}
            direction={dir}
            options={sorts()}
            onSelect={selectSort}
            onToggleDirection={toggleDir}
          />
        </div>
      </div>

      {shown.length === 0 ? (
        <p className="py-10 text-center text-sm text-muted-foreground">
          {playlists.length === 0
            ? copy("PL7")
            : copy("PL8", { query: query.trim() })}
        </p>
      ) : (
        // Same grid + boxed card as the live library: 4 columns on desktop, 5 on the 24" column
        // (den.css, Rem, Dec 22), art in a bordered box.
        <ul className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4 min-[118.75rem]:grid-cols-5">
          {shown.map((p, i) => (
            <li key={p.id} className="relative">
              <Link
                href={`/playlists/${p.id}`}
                className="group block rounded-lg border border-border bg-card p-3 transition-colors hover:border-white/25 hover:bg-accent/40"
              >
                <PlaylistThumb src={p.image} name={p.name} priority={i < 8} />
                <p className="mt-3 truncate text-sm font-medium select-text">{p.name}</p>
                {/* leading-none: the line's own leading sat under the text and made the card's bottom
                    look deeper than its sides (Rem, Dec 24). Not truncate, which would clip the g. */}
                <p className="mt-0.5 pr-7 text-xs leading-none whitespace-nowrap tabular-nums text-muted-foreground">
                  {copy("PL9", { n: p.trackCount })}
                </p>
              </Link>
              {/* The tile's link back to Spotify (Developer Policy II.4; 71779 C2): a sibling of
                  the tile's Link, since a link cannot hold one, set in the text row beside the
                  song count, never over the cover. Its center is the count line's (1px border +
                  p-3 + half the 0.75rem line - half its own 1.75rem), and its drawn right edge is
                  the cover's (the glyph stops 0.083rem inside its size-4 box). */}
              <a
                href={spotifyPlaylistUrl(p.id)}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={shell("SH20")}
                title={shell("SH20")}
                data-listen-on-spotify
                className="tap44 absolute right-[calc(1px+0.29rem)] bottom-[calc(1px+0.25rem)] rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <ExternalLink className="size-4" />
              </a>
            </li>
          ))}
        </ul>
      )}

      {/* Bottom-centered search island (search moved out of the header row). Under 20
          playlists the page is too short to need searching — the island just covers tiles. */}
      {playlists.length >= 20 && (
        <SearchIsland query={query} onQuery={setQuery} headerLogo placeholder={copy("PL10")} />
      )}
    </div>
  );
}
