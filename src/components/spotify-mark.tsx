"use client";

import { useNowPlaying } from "@/components/now-playing-context";
import { shell } from "@/lib/copy/shell";
import { cn } from "@/lib/utils";
import {
  SPOTIFY_HOME_URL,
  SPOTIFY_ICON_PX,
  SPOTIFY_ICON_SRC,
  SPOTIFY_LOGO_MIN_PX,
  SPOTIFY_LOGO_SRC,
  spotifyTrackUrl,
} from "@/lib/spotify-brand";

// Spotify's logo (Developer Policy II.4.1; Design guidelines "Attribution"). It is in the app header,
// so on every page there (Rem, Dec 24: the header "stays there the entire time", "not in every literal
// view"), and on Home and Playlists while phone search hides that one; no page carries its own. The
// header shows the full logo from 768px and the icon alone below, where the full one does not fit;
// search shows the full one. 70px wide is their minimum, growing with the root on big screens. The
// padding is the clear space they ask for, half the icon's height, and makes a 45px tap target; the
// negative margins keep it from growing the row. width and height are the files' own proportions, so
// its place is held before the file loads. It links to the playing song, which on a phone is
// that song's one visible link to Spotify, else to Spotify.
export function SpotifyMark({ header = false }: { header?: boolean }) {
  const { playing } = useNowPlaying();
  const id = playing?.track?.id;
  return (
    <a
      href={id ? spotifyTrackUrl(id) : SPOTIFY_HOME_URL}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={shell("SH55")}
      data-spotify-mark
      className={cn(
        "block shrink-0 rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-[var(--bamboo)]",
        // On the phone the sides stop short of the last tab's and the chip's own tap targets; the row's
        // gaps and those targets' empty edges hold the rest of the clear space.
        header
          ? "-my-[11px] -mr-[7px] -ml-[10px] py-[11px] pr-[7px] pl-[10px] max-[24.375rem]:-mr-[4px] max-[24.375rem]:-ml-[7px] max-[24.375rem]:pr-[4px] max-[24.375rem]:pl-[7px] sm:-mx-[10px] sm:px-[10px] md:-my-[13px] md:py-[13px]"
          : "-mx-[10px] -my-[13px] px-[10px] py-[13px]",
      )}
    >
      {header ? (
        <picture>
          <source media="(min-width: 48rem)" srcSet={SPOTIFY_LOGO_SRC} width={823} height={225} />
          <img
            src={SPOTIFY_ICON_SRC}
            width={236}
            height={225}
            alt={shell("SH56")}
            className="block h-auto w-(--icon-w) max-w-none md:w-(--logo-w)"
            style={{ "--icon-w": `${SPOTIFY_ICON_PX}px`, "--logo-w": LOGO_W } as React.CSSProperties}
          />
        </picture>
      ) : (
        <img src={SPOTIFY_LOGO_SRC} width={823} height={225} alt={shell("SH56")} className="block h-auto max-w-none" style={{ width: LOGO_W }} />
      )}
    </a>
  );
}

const LOGO_W = `max(${SPOTIFY_LOGO_MIN_PX}px, 4.375rem)`;
