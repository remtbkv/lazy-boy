"use client";

import { useEffect, useRef, useState } from "react";
import { dockDataAction, type DockData } from "../history-actions";
import { ActionDock } from "./dock";

// The dock renders instantly with an empty library, then fills it in from a background fetch.
// Nothing on first paint needs the playlists — only the panel a click opens does, and by then
// this has long since resolved. Keeping it out of the server render is what lets the shell
// flush immediately instead of waiting on ~180 rows. `syncedAt: undefined` = not known yet:
// PlaylistsSync waits for the real stamp, where `null` would read as an empty store and kick a
// cold-start scan on every Home mount (finding 70155-1).
const EMPTY: DockData = { playlists: [], backupPref: false, syncedAt: undefined };

/** A sheet opened on a list older than this asks for it again. Home stays open for hours, and
 *  the list was read once at mount: a playlist made since (in Spotify, or by Merge) was missing
 *  from the picker, and a new user's empty first answer stayed for the visit (lane 71787,
 *  finding 2). */
export const DOCK_STALE_MS = 60_000;

export function DockLoader() {
  const [data, setData] = useState<DockData>(EMPTY);
  // A failed load used to leave every sheet on "Loading your playlists…" for the visit (burn
  // review 2026-10-03, U1). It is retried when a sheet opens, or from the sheet's Retry.
  const [failed, setFailed] = useState(false);
  const alive = useRef(true);
  const loading = useRef(false);
  // When the last answer landed (0: none yet) and whether it was empty, for onOpen.
  const loadedAt = useRef(0);
  const empty = useRef(true);

  const load = () => {
    if (loading.current) return;
    loading.current = true;
    setFailed(false);
    dockDataAction()
      .then(
        (d) => {
          if (!alive.current) return;
          loadedAt.current = Date.now();
          empty.current = d.playlists.length === 0;
          setData(d);
          // The one part of Home that is genuinely a second round trip, so it gets its own
          // mark (read by src/lib/metrics-client.ts, shown on /usage). Marked on arrival
          // rather than on the next paint: nothing on screen changes until a panel is opened,
          // so "arrived" is the whole readiness story here.
          performance.mark("lb:dock-ready");
        },
        () => {
          if (alive.current) setFailed(true);
        },
      )
      .finally(() => {
        loading.current = false;
      });
  };

  // A sheet is opening: ask again when there is no answer yet, the last one was empty (a new
  // user's library scan may have landed since), or it is over DOCK_STALE_MS old.
  const onOpen = () => {
    if (loadedAt.current === 0 || empty.current || Date.now() - loadedAt.current > DOCK_STALE_MS) load();
  };

  useEffect(() => {
    alive.current = true;
    load();
    return () => {
      alive.current = false;
    };
  }, []);

  // onLibraryChanged: the cold-start watcher (PlaylistsSync) refreshes the server components as
  // the first scan lands; this list is client state, so it asks again then too.
  // libraryEmpty: an answer with no playlists and a sync stamp is a library with none, not one still
  // loading (EMPTY, the state before any answer, has no stamp; a typeof check, so an undefined stamp
  // reads as none too).
  return (
    <ActionDock
      {...data}
      loadFailed={failed}
      libraryEmpty={data.playlists.length === 0 && typeof data.syncedAt === "string"}
      onRetry={load}
      onOpen={onOpen}
      onLibraryChanged={load}
    />
  );
}
