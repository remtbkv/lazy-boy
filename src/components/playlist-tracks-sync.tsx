"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { clearIfSignedOut, pageUserHeader } from "@/lib/user-storage";
import { useUid } from "@/components/user-context";

// Re-fetches a playlist's tracks into the cache when they changed, then refreshes the view.
// The detail page renders this on every visit with a cached track list, with the cached
// snapshot_id; the route makes ONE cheap call to read the current snapshot_id and only
// re-paginates when it differs from the cached one the client sent, so an unchanged
// playlist is never re-paginated but each visit costs that one Spotify header read. It
// just fires once on mount; the cooldown (keyed by playlist + snapshot) guards
// double-fires, at most one read per playlist per minute per tab, without blocking a
// genuinely new snapshot.
const COOLDOWN_MS = 60 * 1000;
const lastAttempt = new Map<string, number>();
// Each key's request while it is in flight; resolves true when the tracks changed.
const inFlight = new Map<string, Promise<boolean>>();

export function PlaylistTracksSync({
  playlistId,
  snapshot,
}: {
  playlistId: string;
  snapshot?: string;
}) {
  const router = useRouter();
  const uid = useUid();
  useEffect(() => {
    const key = `${playlistId}:${snapshot ?? ""}`;
    // A run that finds this key's request in flight joins it instead of returning at the
    // cooldown: under StrictMode the run that sent it is cleaned up before the answer, and
    // the remounted run is the one left to refresh the view (70155-4).
    let request = inFlight.get(key);
    if (!request) {
      if (Date.now() - (lastAttempt.get(key) ?? 0) < COOLDOWN_MS) return;
      lastAttempt.set(key, Date.now());
      request = fetch(`/api/playlists/${playlistId}/tracks`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...pageUserHeader(uid) },
        body: JSON.stringify({ snapshot }),
      })
        .then((r) => {
          clearIfSignedOut(r, uid);
          return r.json();
        })
        .then((d) => {
          // Only refresh when the tracks actually changed — an unchanged snapshot returns
          // {ok:true, changed:false} and must not trigger a needless re-render.
          if (!(d.ok && d.changed)) return false;
          // The refreshed page renders with the snapshot the route just stored: stamp its key
          // first, so that render does not POST again for a second header read (70155-3).
          lastAttempt.set(`${playlistId}:${d.snapshot ?? ""}`, Date.now());
          return true;
        })
        .catch(() => false)
        .finally(() => inFlight.delete(key));
      inFlight.set(key, request);
    }
    let mounted = true;
    void request.then((changed) => {
      if (mounted && changed) router.refresh();
    });
    return () => {
      mounted = false;
    };
  }, [playlistId, snapshot, router, uid]);
  return null;
}
