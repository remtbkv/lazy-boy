// What a 404 on reading a playlist tells the user (review of lane 72721, item 4). Spotify answers
// 404 for a deleted playlist, and the review reports it also answers 404 to apps registered since
// its November 2024 change for its own editorial and algorithmic playlists (Discover Weekly and the
// like); docs/GOTCHAS.md did not record that before this lane, and no read of one has been logged
// here. So PLAYLIST_GONE is said only where the app knows the playlist was readable: the user owns
// its stored row, or its tracks were read before (a stored snapshot). A stored row of another owner
// gets FORBIDDEN_PLAYLIST; a playlist the app knows nothing of keeps the 404, which fail() answers
// with SOMETHING_WENT_WRONG.
import "server-only";
import { SpotifyError } from "@/lib/spotify";
import { FORBIDDEN_PLAYLIST, PLAYLIST_GONE } from "@/lib/spotify/messages";
import type { UserStore } from "@/lib/db";

export async function playlist404(store: UserStore, id: string, e: SpotifyError): Promise<SpotifyError> {
  const known = await Promise.all([store.getStoredPlaylist(id), store.getMeId(), store.getPlaylistSnapshot(id)]).catch(
    () => null,
  );
  if (!known) return e;
  const [row, meId, snapshot] = known;
  if ((row && meId && row.ownerId === meId) || snapshot !== null) return new SpotifyError(404, PLAYLIST_GONE);
  if (row) return new SpotifyError(404, FORBIDDEN_PLAYLIST);
  return e;
}
