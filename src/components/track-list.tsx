"use client";

import { useEffect, useMemo, useState } from "react";
import { Clock3, Pause, Play } from "lucide-react";
import { toast } from "@/lib/toast";
import { playPlaylistTrackAction } from "@/app/(app)/actions";
import { AlbumThumb } from "@/components/album-thumb";
import { HoverTip } from "@/components/hover-tip";
import { useNowPlaying } from "@/components/now-playing-context";
import { SortMenu } from "@/components/sort-menu";
import { TrackContextMenu } from "@/components/track-context-menu";
import { Badge } from "@/components/ui/badge";
import { formatDuration } from "@/lib/format";
import { settleAction } from "@/lib/home-recovery";
import { playThenShow } from "@/lib/np-change";
import type { Track } from "@/lib/spotify";
import { errors } from "@/lib/copy/errors";
import { playlist } from "@/lib/copy/playlist";

type Sort = "original" | "title" | "artist" | "album" | "recent";

// "Custom" is the playlist's native order (default). The rest sort, and clicking the
// active one flips direction.
const sorts = (): { key: Sort; label: string }[] => [
  { key: "original", label: playlist("PD6") },
  { key: "title", label: playlist("PD7") },
  { key: "artist", label: playlist("PD8") },
  { key: "album", label: playlist("PD9") },
  { key: "recent", label: playlist("PD10") },
];
const DEFAULT_DIR: Record<Exclude<Sort, "original">, "asc" | "desc"> = {
  title: "asc",
  artist: "asc",
  album: "asc",
  recent: "desc", // newest-added first
};

export function TrackList({
  tracks,
  duplicatePositions,
  playlistId,
  canRemove = false,
}: {
  tracks: Track[];
  // Indices into `tracks` of the later copies of a repeated song (never the first copy).
  duplicatePositions: number[];
  // The playlist these tracks belong to; only passed to the menu (for "Remove
  // from this playlist") when it's one the user owns.
  playlistId?: string;
  canRemove?: boolean;
}) {
  const { playing, toggle, playOptimistic } = useNowPlaying();
  const currentId = playing?.track.id;
  const isPlayingNow = playing?.isPlaying ?? false;
  const dupes = useMemo(() => new Set(duplicatePositions), [duplicatePositions]);
  const [sort, setSort] = useState<Sort>("original");
  const [dir, setDir] = useState<"asc" | "desc">("asc");
  const [menu, setMenu] = useState<{ x: number; y: number; track: Track; pos: number } | null>(
    null,
  );
  // Spotify-ported row selection: click or right-click holds a wash on the row (see
  // den.css .den-rowstate) so the context menu's target is visible; outside click clears.
  const [selRow, setSelRow] = useState<string | null>(null);
  const selectRow = (key: string) => {
    if (window.matchMedia("(hover: hover)").matches) setSelRow(key);
  };
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const el = e.target;
      if (el instanceof Element && el.closest(".den-rowstate, [data-den-menu], [role='menu'], [role='dialog']"))
        return;
      setSelRow(null);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, []);
  // Rows (indices into `tracks`) removed this session — filtered out immediately so the row
  // disappears without waiting on the server revalidation. By position, not uri: removing
  // one copy of a repeated song keeps the others.
  const [removed, setRemoved] = useState<Set<number>>(new Set());
  // Once the server list changes it's authoritative — drop the optimistic set, or a
  // track later re-added to the playlist would stay hidden until a full remount.
  // (Adjust-state-during-render, per React's "you might not need an effect".)
  const [prevTracks, setPrevTracks] = useState(tracks);
  if (prevTracks !== tracks) {
    setPrevTracks(tracks);
    if (removed.size) setRemoved(new Set());
  }

  // Double-click a row → play that track within the playlist context, so playback
  // continues through the rest of the playlist (like Spotify). Clears the accidental
  // word-selection a double-click makes on the title text.
  function play(t: Track) {
    if (!playlistId) return;
    window.getSelection?.()?.removeAllRanges();
    // On success, show the now-playing highlight on this row right away; the poll confirms.
    // playThenShow stamps when the action went out, for the np-change beacon's click → render.
    // settleAction turns a transport failure into {ok:false}, so it is a toast, not a rejection.
    void playThenShow(
      () => settleAction(playPlaylistTrackAction(playlistId, t.uri)),
      (startedAt) =>
        playOptimistic(
          { id: t.id, title: t.title, artist: t.artist, albumImage: t.albumImage ?? null },
          t.durationMs ?? 0,
          startedAt,
        ),
    ).then((r) => {
      if (!r.ok) toast.error(r.error);
    });
  }

  function selectSort(k: Sort) {
    if (k === "original") {
      setSort("original");
    } else if (k === sort) {
      setDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSort(k);
      setDir(DEFAULT_DIR[k]);
    }
  }

  const sorted = useMemo(() => {
    const all = tracks.map((t, pos) => ({ t, pos }));
    const base = removed.size ? all.filter((r) => !removed.has(r.pos)) : all;
    if (sort === "original") return base;
    const f = dir === "asc" ? 1 : -1;
    const arr = [...base];
    switch (sort) {
      case "title":
        arr.sort(({ t: a }, { t: b }) => f * a.title.localeCompare(b.title));
        break;
      case "artist":
        arr.sort(({ t: a }, { t: b }) => f * a.artist.localeCompare(b.artist));
        break;
      case "album":
        arr.sort(({ t: a }, { t: b }) => f * (a.album ?? "").localeCompare(b.album ?? ""));
        break;
      case "recent":
        arr.sort(({ t: a }, { t: b }) => f * (a.addedAt ?? "").localeCompare(b.addedAt ?? ""));
        break;
    }
    return arr;
  }, [tracks, sort, dir, removed]);

  return (
    <div className="space-y-2">
      {/* Track count + length live in the playlist header (next to the cover); don't
          repeat the count here. Keep only the duplicates note (shown nowhere else) and
          the sort control. */}
      <div className="flex items-center justify-end gap-2">
        {dupes.size > 0 ? (
          <p className="mr-auto text-sm text-muted-foreground">
            {playlist(dupes.size === 1 ? "PD11" : "PD12", { n: dupes.size })}
          </p>
        ) : null}
        <SortMenu
          value={sort}
          direction={sort === "original" ? undefined : dir}
          options={sorts()}
          onSelect={selectSort}
        />
      </div>

      {/* On desktop, cap the list to the space under the playlist header so the
          page itself doesn't scroll — you scroll within this box. On phones the
          header stacks taller and a boxed scroll-within-scroll feels wrong, so the
          list just flows and the page scrolls normally. */}
      {/* Sizes to its content — one song shows just one row — and only scrolls once
          it would exceed the cap. */}
      {/* From a 13" laptop up (xl) Album also spans a 6.05rem track after it, which the fr tracks
          give up: Title is 4rem narrower and Album starts 4rem further left at every width
          (2/3.4 of 6.05rem plus the 0.75rem gap; Rem, Dec 23, as on Home). */}
      <div className="thin-scroll rounded-lg border border-border sm:max-h-[calc(100vh-25rem)] sm:overflow-y-auto">
        {/* column header — sticks while the list scrolls inside the box (desktop) */}
        <div className="z-10 grid grid-cols-[1.5rem_1fr_auto] items-center gap-3 border-b border-border bg-background px-3 py-2 text-xs font-medium uppercase tracking-wide text-muted-foreground sm:sticky sm:top-0 md:grid-cols-[1.5rem_2fr_1.4fr_auto] xl:grid-cols-[1.5rem_2fr_1.4fr_6.05rem_auto]">
          <span className="text-right">#</span>
          <span>{playlist("PD7")}</span>
          <span className="hidden md:block xl:col-span-2">{playlist("PD9")}</span>
          <span className="pr-1">
            <Clock3 className="size-3.5" />
          </span>
        </div>

        <ul>
          {sorted.map(({ t, pos }, i) => {
            const isCurrent = !!currentId && currentId === t.id;
            return (
            <li key={`${t.id}-${i}`} id={`t-${t.id}`} className="scroll-mt-24">
              <div
                className={
                  "den-rowstate relative grid cursor-default [-webkit-touch-callout:none] grid-cols-[1.5rem_1fr_auto] items-center gap-3 rounded-md px-3 py-2 outline-none transition-colors focus-visible:bg-white/[0.06] md:grid-cols-[1.5rem_2fr_1.4fr_auto] xl:grid-cols-[1.5rem_2fr_1.4fr_6.05rem_auto]" +
                  (selRow === `${t.id}-${i}` ? " den-rowsel" : "") +
                  (isCurrent ? " bg-white/5" : "")
                }
                onClick={() => selectRow(`${t.id}-${i}`)}
                onDoubleClick={() => play(t)}
                // The keyboard path (lane 71787, finding 7): a row takes focus, Enter plays it as a
                // double-click does, and the menu key or Shift+F10 (the browser's keyboard
                // contextmenu, which may carry no pointer position) opens the menu at the row.
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key !== "Enter" || e.target !== e.currentTarget) return;
                  e.preventDefault();
                  selectRow(`${t.id}-${i}`);
                  play(t);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation(); // don't let the menu's own outside-click closer fire
                  selectRow(`${t.id}-${i}`);
                  const r = e.clientX === 0 && e.clientY === 0 ? e.currentTarget.getBoundingClientRect() : null;
                  setMenu({ x: r ? r.left + 16 : e.clientX, y: r ? r.bottom : e.clientY, track: t, pos });
                }}
              >
                <span className="flex items-center justify-end text-right text-xs tabular-nums text-muted-foreground">
                  {isCurrent ? (
                    <HoverTip label={isPlayingNow ? playlist("PD15") : playlist("PD14")} placement="top">
                      <button
                        type="button"
                        aria-label={isPlayingNow ? playlist("PD15") : playlist("PD14")}
                        onClick={(e) => {
                          e.stopPropagation();
                          // Same failure surface as the now-playing chip: a Premium or
                          // no-device refusal flips the icon back, so say why.
                          void toggle().then((r) => {
                            if (!r.ok) toast.error(r.error ?? errors("ER19"));
                          });
                        }}
                        onDoubleClick={(e) => e.stopPropagation()}
                        className="flex size-5 items-center justify-center text-primary"
                      >
                        {isPlayingNow ? (
                          <Pause className="size-3.5" fill="currentColor" />
                        ) : (
                          <Play className="size-3.5 translate-x-px" fill="currentColor" />
                        )}
                      </button>
                    </HoverTip>
                  ) : (
                    i + 1
                  )}
                </span>
                <div className="flex min-w-0 items-center gap-3">
                  <AlbumThumb src={t.albumImage} />
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span
                        className={
                          "truncate text-sm select-none sm:select-text" +
                          (isCurrent ? " text-primary" : "")
                        }
                      >
                        {t.title}
                      </span>
                      {dupes.has(pos) ? (
                        <Badge variant="secondary" className="shrink-0 text-[10px] sm:text-[0.625rem]">
                          {playlist("PD13")}
                        </Badge>
                      ) : null}
                    </div>
                    <span className="block truncate text-xs text-muted-foreground select-none sm:select-text">
                      {t.artist}
                    </span>
                  </div>
                </div>
                <span className="hidden truncate text-sm text-muted-foreground select-none sm:select-text md:block xl:col-span-2">
                  {t.album ?? "—"}
                </span>
                <span className="pr-1 text-right text-sm tabular-nums text-muted-foreground">
                  {formatDuration(t.durationMs)}
                </span>
              </div>
            </li>
            );
          })}
        </ul>
      </div>

      {menu ? (
        <TrackContextMenu
          track={menu.track}
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          removeFrom={
            canRemove && playlistId
              ? {
                  playlistId,
                  position: menu.pos,
                  // The copies this list shows; the action refuses when the store holds another
                  // count (finding 71785-3).
                  copies: tracks.filter((t, i) => t.uri === menu.track.uri && !removed.has(i)).length,
                }
              : undefined
          }
          onRemoved={() => setRemoved((prev) => new Set(prev).add(menu.pos))}
        />
      ) : null}
    </div>
  );
}
