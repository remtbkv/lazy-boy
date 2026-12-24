import { Suspense } from "react";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { notFound } from "next/navigation";
import { requirePageUser } from "@/lib/require-user";
import { getSpotify } from "@/lib/session";
import { forUser, type UserStore } from "@/lib/db";
import { duplicatePositions } from "@/lib/spotify/domain";
import { formatListenTime } from "@/lib/format";
import { SpotifyError, spotifyCooldownMs, type Track, type Playlist } from "@/lib/spotify";
import { allowUserCall, PLAYLIST_HEADER_LIMIT } from "@/lib/user-bucket";
import { FORBIDDEN_PLAYLIST } from "@/lib/spotify/messages";
import { PlaylistThumb } from "@/components/playlist-thumb";
import { PlaylistTracksSync } from "@/components/playlist-tracks-sync";
import { TrackList } from "@/components/track-list";
import { Skeleton } from "@/components/ui/skeleton";
import { spotifyPlaylistUrl } from "@/lib/spotify-brand";

export default async function PlaylistDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;

  // This page's own gate, not the (app) layout's: a layout and its page render in PARALLEL,
  // so the layout's redirect does not stop this page from reading the store and flushing the
  // result into the redirect's body (see the same note on ../page.tsx). The cached path below
  // never calls getSpotify(), so without this there is no session check on it at all.
  // requirePageUser: no session or uid → /login; a dead Spotify grant → /reconnect (multi-user
  // PLAN.md §5.4, decision 20); identity check down → a retryable error, never a read.
  const store = forUser((await requirePageUser()).uid);

  // Render entirely from the local store — no Spotify call on the critical path, except one header
  // read for a playlist with no stored row (below, Rem's call 20). A live
  // call here (even the single "get header" one) blocks the whole page for the full
  // Retry-After window whenever Spotify is rate-limiting, which is what made detail pages
  // take 10+ seconds. Freshness is checked in the background instead (PlaylistTracksSync),
  // which only re-paginates when the snapshot_id actually changed.
  const [meId, cachedTracks, cachedSnapshot, stored] = await Promise.all([
    store.getMeId(),
    store.getPlaylistTracks(id),
    store.getPlaylistSnapshot(id),
    store.getStoredPlaylist(id),
  ]);
  let cached = stored;
  // If the cold path below fetches the live header, hand it to <Tracks> so it doesn't
  // re-fetch the same playlist a second time.
  let coldLive: Playlist | undefined;

  // With no stored row we ask Spotify once, for the header and to surface a real 404: an unknown
  // id (a stale link to a deleted playlist), and a playlist opened by link outside the library,
  // whose tracks may be stored with no row, which a scan never gives one. That read shows its real
  // name and track count where the page said "Playlist" over the stored count (Rem's call 20 A,
  // Dec 23, 2026; 70787-2). A stored row still renders with no Spotify call.
  // The read's answer is kept (plhead:<id>), so a later visit or router.refresh() shows it with no
  // read until the next change to the playlist list, which drops every kept header of a playlist in
  // no list (db.ts, lane 72734 item 5), and the next visit reads it again (lane 72736). The read is under the per-user limit and is skipped while Spotify's cooldown is open, and
  // a 429 on it is not waited out: the page shows "Playlist" over the stored tracks instead, or
  // the cold list's own load below (review of lane 72721, item 5).
  const hasStoredTracks = cachedTracks.length > 0 || cachedSnapshot !== null;
  const kept = cached ? null : await store.getPlaylistHeader(id).catch(() => null);
  if (kept) cached = { id, ...kept };
  if (!cached && headerReadAllowed(store.uid)) {
    const sp = await getSpotify(store.uid, "playlist-detail", "tick");
    try {
      const live = await sp.playlist(id);
      coldLive = live;
      cached = {
        id,
        name: live.name,
        ownerId: live.ownerId,
        image: live.image,
        trackCount: live.trackCount,
      };
      const header = { name: live.name, ownerId: live.ownerId, image: live.image, trackCount: live.trackCount };
      await store.storePlaylistHeader(id, header).catch(() => {});
    } catch (e) {
      if (e instanceof SpotifyError && e.status === 404) notFound();
      // Stored tracks to fall back on render under the plain title, as before call 20; only
      if (!hasStoredTracks) {
        // with nothing cached to fall back on — show a note naming the cause instead of a 500
        // error page: another account's playlist (403), or anything else, a rate limit included,
        // which is the app's own pacing and never blamed on Spotify (Rem's call 3). In the
        // page container every other return uses: the layout has no <main>, so without it the note ran
        // edge to edge under the header (lane 71787, finding 8).
        const status = e instanceof SpotifyError ? e.status : 0;
        const message =
          status === 403 ? FORBIDDEN_PLAYLIST : "Couldn't load this playlist right now. Refresh to try again.";
        return (
          <main className="mx-auto w-full max-w-5xl flex-1 px-4 pb-24 pt-7 sm:px-6 sm:pb-6 sm:pt-6">
            <div className="space-y-6">
              <Link
                href="/playlists"
                className="inline-flex w-fit items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:border-white/25 hover:bg-accent hover:text-foreground"
              >
                <ArrowLeft className="size-4" />
                All playlists
              </Link>
              <div className="rounded-lg border border-border bg-card p-6 text-center text-sm text-muted-foreground">
                {message}
              </div>
            </div>
          </main>
        );
      }
    }
  }

  const name = cached?.name ?? "Playlist";
  const image = cached?.image ?? null;
  const ownerId = cached?.ownerId ?? null;
  const trackCount = cached?.trackCount ?? cachedTracks.length;
  const isMine = !!meId && ownerId === meId;
  const totalMs = cachedTracks.reduce((sum, t) => sum + (t.durationMs ?? 0), 0);
  // Cold cache: start the live fetch here, behind the gate; <Tracks> only awaits it. Cold means
  // no tracks AND no snapshot: an empty playlist's [] stored with its snapshot is cached (70173-1).
  const coldLoad =
    cachedTracks.length === 0 && cachedSnapshot === null ? loadColdTracks(store, id, coldLive) : null;

  // The (app) layout no longer wraps children in a <main> — each page owns its own, because
  // Home needs a viewport lock and the others don't. This is the standard page container, except
  // its bottom from sm up: sm:pb-6, not sm:pb-20 (room for a search pill this page has none of), so
  // the page around the list's capped box (track-list.tsx) fits the window (lane 72712).
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-4 pb-24 pt-7 sm:px-6 sm:pb-6 sm:pt-6">
      <div className="space-y-6">
        <Link
          href="/playlists"
          className="inline-flex w-fit items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:border-white/25 hover:bg-accent hover:text-foreground"
        >
          <ArrowLeft className="size-4" />
          All playlists
        </Link>

        <div className="flex flex-col gap-6 sm:flex-row sm:items-end">
          {/* The cover links the playlist on Spotify (Developer Policy II.4; Design guidelines
              "Linking to Spotify"; 71779 C2), in place of the Listen on Spotify button Rem had
              removed (Dec 22): the link back stays, with nothing added to the header. */}
          <a
            href={spotifyPlaylistUrl(id)}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Listen on Spotify"
            className="block w-40 shrink-0"
          >
            <PlaylistThumb src={image} name={name} priority />
          </a>
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-3xl font-bold tracking-tight select-text">
              {name}
            </h1>
            {/* The track count, and the total length on its own line under it: no owner id (a
                Spotify user id read as noise) and no separator dot (Rem, Dec 22). The Listen on
                Spotify button went too; the cover above carries the link back. */}
            <p className="mt-1.5 text-sm text-muted-foreground">{trackCount} tracks</p>
            {totalMs > 0 ? (
              <p className="text-sm text-muted-foreground">{formatListenTime(totalMs)}</p>
            ) : null}
          </div>
        </div>

        {/* Serve the cached track list instantly (no Spotify pagination on render); a
          background check refreshes it only when the playlist's snapshot_id changed.
          First ever visit (cold cache: no tracks and no snapshot stored) streams a live fetch
          that also fills the cache. */}
        {coldLoad === null ? (
          <>
            <TrackList
              tracks={cachedTracks}
              duplicatePositions={duplicatePositions(cachedTracks)}
              playlistId={id}
              canRemove={isMine}
            />
            <PlaylistTracksSync
              playlistId={id}
              snapshot={cachedSnapshot ?? undefined}
            />
          </>
        ) : (
          <Suspense fallback={<TracksSkeleton />}>
            <Tracks load={coldLoad} playlistId={id} canRemove={isMine} />
          </Suspense>
        )}
      </div>
    </main>
  );
}

// The row-less header read: none while Spotify's shared cooldown is open, and at most the per-user
// limit's reads a minute (review of lane 72721, item 5).
function headerReadAllowed(uid: UserStore["uid"]): boolean {
  if (spotifyCooldownMs() > 0) return false;
  return allowUserCall("playlist-header", uid, Date.now(), PLAYLIST_HEADER_LIMIT.limit, PLAYLIST_HEADER_LIMIT.windowMs);
}

// Cold-cache path: fetch live from Spotify, fill the cache (with the real snapshot so
// future visits stay on the fast cache path). Started by the page body, after its gate, and
// handed to <Tracks> as a promise: the list still streams in under Suspense, but no nested
// component reads user data or calls Spotify on its own (multi-user PLAN.md T3, static check
// S8), so the page's gate covers it.
async function loadColdTracks(
  store: UserStore,
  id: string,
  live: Playlist | undefined,
): Promise<{ tracks: Track[] | null; status: number }> {
  const sp = await getSpotify(store.uid, "playlist-detail");
  let tracks: Track[] | null = null;
  let snapshot: string | undefined;
  let status = 0;
  try {
    // Reuse the header the cold path already fetched (if any) — only the track list is
    // still missing — instead of paying for a second sp.playlist(id) call.
    if (live) {
      snapshot = live.snapshot;
      tracks = await sp.playlistTracks(id);
    } else {
      // Header first, then the tracks, as the tracks route does: a change mid-read then leaves
      // the stored snapshot older than the tracks, which the next check re-fetches. Read in
      // parallel, the header could answer after an edit the items page missed, and the old
      // tracks would sit under the new snapshot, which no check re-fetches (finding 70116-4).
      // Costs one round trip on this path; the same two Spotify calls.
      snapshot = (await sp.playlist(id)).snapshot;
      tracks = await sp.playlistTracks(id);
    }
  } catch (e) {
    status = e instanceof SpotifyError ? e.status : 0;
    tracks = null;
  }
  if (tracks) await store.storePlaylistTracks(id, tracks, snapshot);
  return { tracks, status };
}

async function Tracks({
  load,
  playlistId,
  canRemove,
}: {
  load: ReturnType<typeof loadColdTracks>;
  playlistId: string;
  canRemove: boolean;
}) {
  const { tracks, status } = await load;
  if (!tracks) {
    // The same pick as the page's cold header read: another account's playlist (403), or anything
    // else (a rate limit, a 5xx, a network error: status 0).
    return (
      <div className="rounded-lg border border-border bg-card p-6 text-center text-sm text-muted-foreground">
        {status === 403 ? FORBIDDEN_PLAYLIST : "Couldn't load this playlist's tracks right now. Refresh to try again."}
      </div>
    );
  }
  return (
    <TrackList
      tracks={tracks}
      duplicatePositions={duplicatePositions(tracks)}
      playlistId={playlistId}
      canRemove={canRemove}
    />
  );
}

function TracksSkeleton() {
  return (
    <div className="space-y-3">
      <Skeleton className="h-5 w-24" />
      <div className="space-y-2 rounded-lg border border-border p-3">
        {Array.from({ length: 8 }).map((_, i) => (
          <div key={i} className="flex items-center gap-3">
            <Skeleton className="size-10 rounded" />
            <div className="flex-1 space-y-1.5">
              <Skeleton className="h-3.5 w-1/2" />
              <Skeleton className="h-3 w-1/3" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
