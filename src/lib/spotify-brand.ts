// Spotify's attribution: the logo files and the links back to Spotify (Spotify-terms lane 71779,
// C1 and C2; Developer Policy II.4 and II.5; Design & Branding guidelines "Attribution", "Using our
// logo" and "Linking to Spotify"; docs/design/directions/COMMON.md §3).
//
// The two files are Spotify's own, unmodified, white for the dark header. A lane may not fetch them:
// Rem saved them from Spotify's downloads, and they are in public/ byte for byte (Dec 20, 2026):
//   public/spotify-logo-white.svg  Full_Logo_White_RGB.svg from
//     https://developer.spotify.com/images/guidelines/design/2024-spotify-full-logo.zip
//   public/spotify-icon-white.svg  Primary_Logo_White_RGB.svg from
//     https://developer.spotify.com/images/guidelines/design/2024-spotify-logo-icon.zip
export const SPOTIFY_LOGO_SRC = "/spotify-logo-white.svg";
export const SPOTIFY_ICON_SRC = "/spotify-icon-white.svg";
/** "The Spotify logo should never be smaller than 70px in digital". */
export const SPOTIFY_LOGO_MIN_PX = 70;
/** "The Spotify icon should never be smaller than 21px in digital". */
export const SPOTIFY_ICON_MIN_PX = 21;
/** The icon file's width here: its circle fills 218.7 of the file's 236.05 units, so it draws 21.3px wide. */
export const SPOTIFY_ICON_PX = 23;

export const SPOTIFY_HOME_URL = "https://open.spotify.com";
export const spotifyTrackUrl = (id: string) => `${SPOTIFY_HOME_URL}/track/${encodeURIComponent(id)}`;
export const spotifyPlaylistUrl = (id: string) => `${SPOTIFY_HOME_URL}/playlist/${encodeURIComponent(id)}`;
