// Typed Spotify endpoints + normalization to domain types. Built on HttpClient.
// Everything above this layer works with Track/Playlist, never raw Spotify JSON.

import { HttpClient, SpotifyError, type Patience, type TokenSource } from "./client";
import type {
  Playlist,
  RawPlaylist,
  RawPlaylistTrackItem,
  RawSavedTrackItem,
  RawTrack,
  SpotifyUser,
  Track,
} from "./types";

const CHUNK = 100;

function normTrack(raw: RawTrack | null): Track | null {
  if (!raw || !raw.id || raw.is_local || raw.type === "episode") return null;
  const artist = raw.artists?.[0]?.name;
  if (!artist) return null;
  const images = raw.album?.images ?? [];
  return {
    id: raw.id,
    artist,
    title: raw.name,
    uri: raw.uri,
    album: raw.album?.name,
    // Middle size (300px): the 64px "smallest" reads blurry in 40–44px thumbs on retina
    // (88 device px from a 64px source). [640, 300, 64] is Spotify's usual ladder.
    albumImage: images[1]?.url ?? images[0]?.url ?? null,
    durationMs: raw.duration_ms,
  };
}

// Spotify HTML-escapes playlist descriptions (&amp;, &#x27;, …); decode the common
// entities so they read as plain text. One pass, so the `&` that `&amp;` yields never
// starts a second entity (`&amp;lt;` is the user's `&lt;`, not `<`).
const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&#039;": "'",
  "&#x27;": "'",
  "&#x2f;": "/",
};
function decodeEntities(s: string): string {
  return s.replace(/&amp;|&lt;|&gt;|&quot;|&#0?39;|&#[xX]27;|&#[xX]2[fF];/g, (m) => ENTITIES[m.toLowerCase()]);
}

function normPlaylist(raw: RawPlaylist): Playlist {
  return {
    id: raw.id,
    name: raw.name,
    // Spotify sometimes stores the literal strings "null"/"undefined" as the
    // description; treat those (and an actual null) as no description.
    description: decodeEntities(
      raw.description && raw.description !== "null" && raw.description !== "undefined"
        ? raw.description
        : "",
    ),
    ownerId: raw.owner.id,
    ownerName: raw.owner.display_name ?? raw.owner.id,
    trackCount: raw.tracks?.total ?? raw.items?.total ?? 0,
    image: raw.images?.[0]?.url ?? null,
    public: raw.public,
    collaborative: raw.collaborative,
    snapshot: raw.snapshot_id,
  };
}

function chunk<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function savedOf(items: RawSavedTrackItem[]): Track[] {
  const out: Track[] = [];
  for (const i of items) {
    const t = normTrack(i.track);
    if (t) out.push({ ...t, addedAt: i.added_at });
  }
  return out;
}

export class Resources {
  readonly http: HttpClient;
  constructor(token: TokenSource, patient: Patience = false, source = "untagged", owner: string | null = null, paceMs = 0) {
    this.http = new HttpClient(token, patient, source, owner, paceMs);
  }

  /** Whole library in native order. It used to sit in a 60-second process-wide cache, the one
   *  cache that would hand one user's library to another once there are two (multi-user
   *  PLAN.md §6.2 layer 4, 01b A6); it saved at most a second /me/playlists read a minute. */
  private async allPlaylists(): Promise<Playlist[]> {
    // An entry that is null, or lacks its id or its owner's, is left out: normPlaylist reads
    // both, and one such entry threw out of every library scan (lane 71769, 71740 A10).
    return (await this.http.getAll<RawPlaylist | null>("/me/playlists?limit=50"))
      .filter((p): p is RawPlaylist => !!p?.id && !!p.owner?.id)
      .map(normPlaylist);
  }

  // ---- current user ----
  async me(): Promise<SpotifyUser> {
    const u = await this.http.get<{
      id: string;
      display_name?: string;
      images?: { url: string }[];
      product?: string;
    }>("/me");
    return {
      id: u.id,
      displayName: u.display_name ?? u.id,
      image: u.images?.[0]?.url ?? null,
      product: u.product,
    };
  }

  // ---- playlists ----
  /** Whole library in native Spotify order (for the grid + persistent store). */
  async myPlaylistsAll(): Promise<Playlist[]> {
    return this.allPlaylists();
  }

  async myPlaylists(onlyMine = false): Promise<Playlist[]> {
    const items = await this.allPlaylists();
    const me = onlyMine ? (await this.me()).id : null;
    return [...items]
      .filter((p) => !onlyMine || p.ownerId === me)
      .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  }

  async playlist(id: string): Promise<Playlist> {
    const raw = await this.http.get<RawPlaylist>(`/playlists/${id}`);
    return normPlaylist(raw);
  }

  /** The playlist's current snapshot_id alone (lane 72737): the library scan reads it again after a
   *  public playlist's tracks, to know the tracks are the version the list reported. No send, wait or
   *  retry of it runs past `deadline` (lane 72748). */
  async playlistSnapshot(id: string, opts: { deadline?: number } = {}): Promise<string | null> {
    const raw = await this.http.get<{ snapshot_id?: string | null }>(`/playlists/${id}?fields=snapshot_id`, opts);
    return raw.snapshot_id ?? null;
  }

  async playlistTracks(
    id: string,
    onProgress?: (collected: number, total: number) => void,
    opts: { paceMs?: number; deadline?: number } = {},
  ): Promise<Track[]> {
    return (await this.playlistTracksCounted(id, onProgress, opts)).tracks;
  }

  /** The playlist's tracks, and how many of its entries were local files or podcast episodes,
   *  which normTrack leaves out of every copy (Merge and Clean say so: 71740 For Rem 6). */
  async playlistTracksCounted(
    id: string,
    onProgress?: (collected: number, total: number) => void,
    opts: { paceMs?: number; deadline?: number } = {},
  ): Promise<{ tracks: Track[]; leftOut: number }> {
    // Spotify migrated playlist tracks to the `/items` endpoint; the old
    // `/tracks` endpoint now returns 403.
    const items = await this.http.getAll<RawPlaylistTrackItem>(
      `/playlists/${id}/items?limit=100`,
      onProgress,
      opts,
    );
    const out: Track[] = [];
    let leftOut = 0;
    for (const i of items) {
      const raw = i.item ?? i.track ?? null;
      if (raw && (raw.is_local || raw.type === "episode")) leftOut++;
      const t = normTrack(raw);
      if (t) out.push({ ...t, addedAt: i.added_at });
    }
    return { tracks: out, leftOut };
  }

  async createPlaylist(name: string, isPublic = false): Promise<{ id: string; name: string }> {
    // Spotify removed `POST /users/{id}/playlists` in the Feb 2026 API changes;
    // the current create endpoint is `POST /me/playlists` (this was the source of
    // the 403 on Save queue / Clean / Merge). Body fields are unchanged.
    // Clamp HERE, the single create path, so the name we send is the name Spotify stores.
    // Callers build names from user playlist names with prefixes ("Cleaned: X", "A + B");
    // a silent Spotify-side truncation made the stored name diverge from every derived
    // name and the clean's name-based exclusion missed its own output (wave-2 audit, A1).
    // The sent name is returned so callers record and show it, not the name they passed:
    // Merge recorded the unclamped "A + B" until the next library scan (finding 7910-1).
    const sent = name.slice(0, 100);
    const pl = await this.http.post<{ id: string }>(`/me/playlists`, {
      name: sent,
      public: isPublic,
      // Always blank — never let a placeholder ("no"/null/a coerced boolean) land in the
      // description, which is public-facing in the user's Spotify.
      description: "",
    });
    return { id: pl.id, name: sent };
  }

  /** Add track URIs in batches of 100. */
  async addItems(playlistId: string, uris: string[]): Promise<void> {
    // Writes go to the `/items` collection (Spotify migrated off `/tracks`).
    for (const batch of chunk(uris, CHUNK)) {
      await this.http.post(`/playlists/${playlistId}/items`, { uris: batch });
    }
  }

  /** Insert track URIs starting at `position` (playlist order), batched. Used by the
   *  clean reconcile to put a wrongly-removed track back where it belongs. */
  async addItemsAt(playlistId: string, uris: string[], position: number): Promise<void> {
    let pos = position;
    for (const batch of chunk(uris, CHUNK)) {
      await this.http.post(`/playlists/${playlistId}/items`, { uris: batch, position: pos });
      pos += batch.length;
    }
  }

  /** Unfollow one of the user's own playlists (Spotify has no hard delete): Service.createFilled's cleanup of a
   *  playlist whose fill failed (lane 71790, finding 71785-4). Lane 71613 removed it with the dead delete action.
   *  `DELETE /me/library`, as saveTrack below: Spotify lists `DELETE /playlists/{id}/followers` as removed
   *  (Feb 2026 changelog). Needs `playlist-modify-public`. */
  async unfollowPlaylist(playlistId: string): Promise<void> {
    await this.http.delete(`/me/library?uris=${encodeURIComponent(`spotify:playlist:${playlistId}`)}`);
  }

  /** Replace a playlist's contents with the given URIs (clears, then adds). */
  async replaceItems(playlistId: string, uris: string[]): Promise<void> {
    // PUT with empty list clears; then add in batches (PUT only accepts up to 100).
    await this.http.put(`/playlists/${playlistId}/items`, { uris: [] });
    await this.addItems(playlistId, uris);
  }

  /** Remove all occurrences of the given track URIs from a playlist. */
  async removeItems(playlistId: string, uris: string[]): Promise<void> {
    // Feb 2026: DELETE moved to `/items` and the body field is `items` (was `tracks`).
    for (const batch of chunk(uris, CHUNK)) {
      await this.http.delete(`/playlists/${playlistId}/items`, {
        items: batch.map((uri) => ({ uri })),
      });
    }
  }

  // ---- library ----
  /** `onHead`: this page-through's own first raw page in savedTracksHead's terms (Spotify's raw
   *  total and raw item 0's added_at, before normTrack drops anything), so a caller can stamp the
   *  change-signals from the same moment as the list it stores (finding 71051-1). */
  async savedTracks(
    onProgress?: (collected: number, total: number) => void,
    opts: {
      paceMs?: number;
      deadline?: number;
      onHead?: (head: { total: number; topAddedAt: string | null }) => void;
    } = {},
  ): Promise<Track[]> {
    let firstTotal: number | null = null;
    const items = await this.http.getAll<RawSavedTrackItem>(
      "/me/tracks?limit=50",
      (collected, total) => {
        // getAll's first call carries the first page's total (0 when the page has none).
        if (firstTotal === null) firstTotal = total;
        onProgress?.(collected, total);
      },
      { paceMs: opts.paceMs, deadline: opts.deadline },
    );
    opts.onHead?.({ total: firstTotal ?? 0, topAddedAt: items[0]?.added_at ?? null });
    return savedOf(items);
  }

  /** One page of Liked Songs, newest first, from `cursor` (null: the first page): the library
   *  scan reads from the top until it meets a stored like (multi-user PLAN §7.7). `topAddedAt` is
   *  the page's raw item 0's added_at, before normTrack drops anything (finding 71012-1). */
  async savedTracksPage(
    cursor: string | null,
  ): Promise<{ tracks: Track[]; total: number; topAddedAt: string | null; next: string | null }> {
    const page = await this.http.page<RawSavedTrackItem>(cursor ?? "/me/tracks?limit=50");
    return {
      tracks: savedOf(page.items),
      total: page.total ?? 0,
      topAddedAt: page.items[0]?.added_at ?? null,
      next: page.next,
    };
  }

  /** Cheap Liked-Songs change-probe: total count + the newest added_at, without
   *  paging the whole list. `/me/tracks` is ordered newest-first, so item 0's
   *  added_at is the latest add. Lets a sync skip the full re-fetch when nothing changed. */
  async savedTracksHead(): Promise<{ total: number; topAddedAt: string | null }> {
    const page = await this.http.get<{ total: number; items: RawSavedTrackItem[] }>(
      "/me/tracks?limit=1",
    );
    return { total: page.total ?? 0, topAddedAt: page.items[0]?.added_at ?? null };
  }

  // ---- player ----
  /** The track loaded RIGHT NOW, playing or paused (isPlaying: false), or null if no track is
   *  loaded (nothing, an episode, a local file) or there is no active device. `/me/player`
   *  returns 204 (→ undefined) with no active device, so we never surface stale "last played" data. */
  async currentlyPlaying(): Promise<{
    track: Track;
    isPlaying: boolean;
    progressMs: number;
    durationMs: number;
    context: { type: string; uri: string } | null;
    /** Spotify's playback-state `timestamp`, epoch ms on Spotify's clock (a cross-check). */
    timestamp?: number;
    /** The device is in a private session: Spotify lists none of its plays. */
    privateSession: boolean;
  } | null> {
    type PlayerState = {
      is_playing?: boolean;
      item?: RawTrack | null;
      currently_playing_type?: string;
      progress_ms?: number;
      timestamp?: number;
      device?: { is_private_session?: boolean } | null;
      context?: { type?: string; uri?: string } | null;
    };
    // `/me/player` alone, one call (NOW_PLAYING_2S.md L2). `/me/player/currently-playing`
    // intermittently 204s DURING playback (right after a track change, a slow desktop client),
    // so this used to ask it first and fall back here: two calls on every idle poll. This
    // endpoint reports the active device's track in that window, 204s only when there is no
    // active device, and also carries the device's private-session flag and `timestamp`.
    const data = await this.http.get<PlayerState | undefined>("/me/player");
    // normTrack rejects episodes/local files; require a real track item. We no
    // longer gate on currently_playing_type === "track" because /me/player reports
    // it as "unknown" while paused, which would hide a legitimately-loaded track.
    if (!data?.item) return null;
    const track = normTrack(data.item);
    if (!track) return null;
    // normTrack picks the 300px middle image (for small thumbs); the now-playing card
    // is much larger, so use the highest-res album image available here.
    const hiRes = data.item.album?.images?.[0]?.url;
    return {
      track: hiRes ? { ...track, albumImage: hiRes } : track,
      isPlaying: Boolean(data.is_playing),
      progressMs: data.progress_ms ?? 0,
      durationMs: track.durationMs ?? 0,
      context: data.context?.uri
        ? { type: data.context.type ?? "", uri: data.context.uri }
        : null,
      ...(typeof data.timestamp === "number" ? { timestamp: data.timestamp } : {}),
      privateSession: data.device?.is_private_session === true,
    };
  }

  /** The cron's probe (multi-user PLAN.md §7.3): `/me/player` alone, one call. It reports the
   *  active device's track even where currently-playing answers 204 mid-playback, and 204 (null
   *  here) only when no device is active. An item that is not a track (an episode) has no id.
   *  `privateSession`: the device is in a private session, whose plays Spotify never lists. */
  async playerState(): Promise<{ trackId: string | null; isPlaying: boolean; progressMs: number; privateSession: boolean } | null> {
    const data = await this.http.get<
      | {
          is_playing?: boolean;
          progress_ms?: number | null;
          item?: { id?: string | null } | null;
          device?: { is_private_session?: boolean } | null;
        }
      | undefined
    >("/me/player");
    if (!data) return null;
    return {
      trackId: data.item?.id ?? null,
      isPlaying: Boolean(data.is_playing),
      progressMs: data.progress_ms ?? 0,
      privateSession: data.device?.is_private_session === true,
    };
  }

  /** Add a track to the active device's playback queue. 404 if no active device. */
  async addToQueue(uri: string): Promise<void> {
    await this.http.post(`/me/player/queue?uri=${encodeURIComponent(uri)}`);
  }

  /** Start playback of a context (playlist/album) on the active device, optionally
   *  jumping to a specific track URI within it. 404 if no active device. */
  async playContext(contextUri: string, offsetUri?: string): Promise<void> {
    await this.http.put("/me/player/play", {
      context_uri: contextUri,
      ...(offsetUri ? { offset: { uri: offsetUri } } : {}),
    });
  }

  /** Play specific track URIs on the active device (no playlist context — e.g. playing
   *  a single song from history). 404 if no active device. */
  async playTracks(uris: string[]): Promise<void> {
    await this.http.put("/me/player/play", { uris });
  }

  /** Transport controls for the active device. Each 404s with no active device. */
  async nextTrack(): Promise<void> {
    await this.http.post("/me/player/next");
  }
  async previousTrack(): Promise<void> {
    await this.http.post("/me/player/previous");
  }
  async resumePlayback(): Promise<void> {
    await this.http.put("/me/player/play");
  }
  async pausePlayback(): Promise<void> {
    await this.http.put("/me/player/pause");
  }
  async seek(positionMs: number): Promise<void> {
    await this.http.put(`/me/player/seek?position_ms=${Math.max(0, Math.floor(positionMs))}`);
  }

  /** Full player state incl. device volume; null when there's no active device.
   *  (`/me/player/currently-playing` omits the device, which save-queue needs to
   *  restore the volume after muting.) Asks for episodes: Spotify's default item type is
   *  `track` alone, so a playing episode came back with no item and ended the save-queue
   *  walk there (finding 8318-1). */
  async playbackState(): Promise<{
    isPlaying: boolean;
    progressMs: number;
    trackId: string | null;
    trackUri: string | null;
    volumePercent: number | null;
    /** Spotify's `repeat_state`: "off", "track" (repeat one) or "context"; null when absent. */
    repeatState?: string | null;
  } | null> {
    const data = await this.http.get<
      | {
          is_playing?: boolean;
          progress_ms?: number;
          repeat_state?: string;
          item?: { id?: string; uri?: string; type?: string } | null;
          device?: { volume_percent?: number | null } | null;
        }
      | undefined
    >("/me/player?additional_types=episode");
    if (!data || !data.item?.uri) return null;
    return {
      isPlaying: Boolean(data.is_playing),
      progressMs: data.progress_ms ?? 0,
      trackId: data.item.id ?? null,
      trackUri: data.item.uri ?? null,
      volumePercent: data.device?.volume_percent ?? null,
      repeatState: data.repeat_state ?? null,
    };
  }

  /** Set active-device volume (0–100). 403s on devices that can't be controlled
   *  (e.g. phones) — callers treat that as "couldn't mute" and carry on. */
  async setVolume(percent: number): Promise<void> {
    const v = Math.max(0, Math.min(100, Math.round(percent)));
    await this.http.put(`/me/player/volume?volume_percent=${v}`);
  }

  /** Save a track to the user's Liked Songs: `PUT /me/library?uris=…`, URIs in the query and
   *  no body (a body was tried in June 2026 and reverted, cec79c2b). Spotify lists the old
   *  `PUT /me/tracks` as removed (Feb 2026 changelog); GET /me/tracks, the read side, stays.
   *  Needs the `user-library-modify` scope. */
  async saveTrack(id: string): Promise<void> {
    await this.http.put(`/me/library?uris=${encodeURIComponent(`spotify:track:${id}`)}`);
  }

  /** The user's last-played tracks with timestamps and the context (playlist/
   *  album/artist) they were played from. Feeds the local listen-history store. */
  async recentlyPlayed(
    limit = 50,
  ): Promise<
    { track: Track; playedAt: string; contextType: string | null; contextUri: string | null }[]
  > {
    const data = await this.http.get<{
      items: {
        track: RawTrack;
        played_at: string;
        context: { type: string; uri: string } | null;
      }[];
    }>(`/me/player/recently-played?limit=${limit}`);
    const out: {
      track: Track;
      playedAt: string;
      contextType: string | null;
      contextUri: string | null;
    }[] = [];
    for (const it of data.items) {
      const t = normTrack(it.track);
      if (!t) continue;
      out.push({
        track: t,
        playedAt: it.played_at,
        contextType: it.context?.type ?? null,
        contextUri: it.context?.uri ?? null,
      });
    }
    return out;
  }

  /** Resolve a playback context URI (spotify:playlist/album/artist:ID) to its
   *  name, so listen history can show "from <playlist>" instead of "playlist".
   *  Returns null if unresolvable (e.g. dev-mode 403 on a non-owned playlist). */
  async contextName(uri: string): Promise<{ name: string; type: string } | null> {
    const m = uri.match(/^spotify:(playlist|album|artist):([A-Za-z0-9]+)/);
    if (!m) return null;
    const [, type, id] = m;
    const endpoint =
      type === "playlist"
        ? `/playlists/${id}?fields=name`
        : type === "album"
          ? `/albums/${id}`
          : `/artists/${id}`;
    try {
      const d = await this.http.get<{ name: string }>(endpoint);
      return { name: d.name, type };
    } catch (e) {
      // 403/404 are permanent for this context (dev-mode forbidden / deleted) — null
      // tells the caller to negative-cache it so it isn't re-fetched every sync.
      // Anything else (429, network) is transient: rethrow so it stays unresolved
      // and gets retried next sync instead of being cached as dead.
      if (e instanceof SpotifyError && (e.status === 403 || e.status === 404)) return null;
      throw e;
    }
  }

  // ---- other users (public) ----
  async user(id: string): Promise<SpotifyUser> {
    const u = await this.http.get<{
      id: string;
      display_name?: string;
      images?: { url: string }[];
    }>(`/users/${id}`);
    return {
      id: u.id,
      displayName: u.display_name ?? u.id,
      image: u.images?.[0]?.url ?? null,
    };
  }

  async userPlaylists(userId: string): Promise<Playlist[]> {
    const items = await this.http.getAll<RawPlaylist>(
      `/users/${userId}/playlists?limit=50`,
    );
    return items
      .map(normPlaylist)
      .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  }
}
