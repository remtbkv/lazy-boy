"use client";

import { useNowPlaying } from "@/components/now-playing-context";
import { cn } from "@/lib/utils";
import { SPOTIFY_HOME_URL, SPOTIFY_LOGO_MIN_PX, SPOTIFY_LOGO_SRC, spotifyTrackUrl } from "@/lib/spotify-brand";

// Spotify's full logo at the right end of a page's first row, on every page that shows Spotify
// content (Developer Policy II.4.1; Design guidelines "Attribution"), never in the app header (Rem,
// Dec 22 and 23). 70px wide, their minimum, growing with the root on big screens. The padding is the
// clear space they ask for, half the icon's height (10px), and makes a 45px tap target; the negative
// margins keep it from growing the row and put the logo's edge on the page's gutter. It links to the
// playing song, which on a phone is that song's one visible link to Spotify, else to Spotify.
export function SpotifyMark({ className }: { className?: string }) {
  const { playing } = useNowPlaying();
  const id = playing?.track?.id;
  return (
    <a
      href={id ? spotifyTrackUrl(id) : SPOTIFY_HOME_URL}
      target="_blank"
      rel="noopener noreferrer"
      aria-label="Open Spotify"
      data-spotify-mark
      className={cn("-my-[13px] -mr-[10px] shrink-0 px-[10px] py-[13px]", className)}
    >
      <img
        src={SPOTIFY_LOGO_SRC}
        alt="Spotify"
        className="block h-auto max-w-none"
        style={{ width: `max(${SPOTIFY_LOGO_MIN_PX}px, 4.375rem)` }}
      />
    </a>
  );
}
