"use client";

import { useEffect, useState } from "react";
import { toast } from "@/lib/toast";
import { trackMenuAction } from "@/app/(app)/actions";
import { armMenuClosers, TrackContextMenu } from "@/components/track-context-menu";
import { useUid } from "@/components/user-context";
import { leaveForAnotherUser } from "@/lib/user-storage";
import { guardSecondTap } from "@/lib/touch-hold";
import type { Track } from "@/lib/spotify";
import { shell } from "@/lib/copy/shell";

// The right-click menu for rows that know a song only by IDENTITY (name + artist) — the
// search results and the day table. The payloads deliberately carry no uri (bytes), so
// the menu resolves it on open through one indexed action (~10 rows) and appears when the
// answer lands — ~a round trip, well under the time a hand takes to leave the mouse.
// A click elsewhere, a scroll or Escape before then closes it, and it never opens.
// A song that isn't in the library store (played once from a foreign context, never
// synced) resolves to nothing; say so instead of showing dead items.
export function IdentityTrackMenu({
  name,
  artist,
  playedFrom,
  x,
  y,
  onClose,
}: {
  name: string;
  artist: string;
  /** When set (day rows), "Play from" offers ONLY the playlist the play actually came
   *  from — the From column's answer — not every playlist holding the song. undefined
   *  (search rows) keeps the full membership list; null/no-match offers none. */
  playedFrom?: string | null;
  x: number;
  y: number;
  onClose: () => void;
}) {
  const uid = useUid();
  const [res, setRes] = useState<{
    track: Track;
    playlists: { id: string; name: string; uri: string }[];
  } | null>(null);

  useEffect(() => {
    let dead = false;
    // Nothing is on screen until the answer lands, but the user can already dismiss the menu:
    // a click elsewhere, a scroll or Escape in that window closes it and drops the answer
    // (finding 7919-2). The open menu arms its own closers.
    const dismiss = () => {
      dead = true;
      disarm();
      onClose();
    };
    // On a phone a click outside also reaches the row under it, which opens that row's menu. A double
    // tap's second click is on the same row, so it stops at the guard and only closes (review 72782, 4).
    const unguard = guardSecondTap({ x, y }, dismiss);
    const unclose = armMenuClosers(dismiss, false);
    const disarm = () => {
      unguard();
      unclose();
    };
    trackMenuAction(uid, name, artist)
      .then((r) => {
        if (!r.ok && r.stale) return leaveForAnotherUser(uid);
        if (dead) return;
        disarm();
        if (r.ok) setRes({ track: r.track, playlists: r.playlists });
        else {
          toast.error(r.error);
          onClose();
        }
      })
      .catch(() => {
        if (!dead) {
          disarm();
          toast.error(shell("SH42"));
          onClose();
        }
      });
    return () => {
      dead = true;
      disarm();
    };
    // Resolve once per open; the identity cannot change while the menu exists.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!res) return null;
  return (
    <TrackContextMenu
      track={res.track}
      x={x}
      y={y}
      onClose={onClose}
      withPlay
      playOnly
      playFrom={
        playedFrom === undefined
          ? res.playlists
          : res.playlists.filter((p) => p.name === playedFrom)
      }
    />
  );
}
