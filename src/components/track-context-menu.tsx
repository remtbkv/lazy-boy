"use client";

import { useEffect, useLayoutEffect, useRef, useState, useTransition, type ReactNode } from "react";
import { CircleMinus, CirclePlus, ExternalLink, ListPlus, ListMusic, Play, Send } from "lucide-react";
import { toast } from "@/lib/toast";
import {
  addToQueueAction,
  playFromPlaylistAction,
  playTrackAction,
  removeFromPlaylistAction,
  saveToLikedAction,
} from "@/app/(app)/actions";
import type { Track } from "@/lib/spotify";
import { useNowPlaying } from "@/components/now-playing-context";
import { useUid } from "@/components/user-context";
import { tabAction } from "@/lib/tab-action";
import { playThenShow } from "@/lib/np-change";
import { spotifyTrackUrl } from "@/lib/spotify-brand";
import { guardSecondTap } from "@/lib/touch-hold";
import { queueForFriendAction } from "@/app/(app)/friends/actions";
import { QueueForFriend } from "@/components/queue-for-friend";
import { errors } from "@/lib/copy/errors";
import { shell } from "@/lib/copy/shell";

// "Play from <playlist>" lists at most this many before it stops being a menu.
const PLAY_FROM_MAX = 3;
// The menu keeps this far from the screen's edges, and without a mouse this far from the finger.
const EDGE = 8;
const FINGER_GAP = 16;

// The menu's dismiss listeners: a click or right-click elsewhere, a scroll, a resize or Escape
// calls onClose. Returns the disarm. IdentityTrackMenu arms the same ones while its menu is
// still resolving, so a dismissal in that window counts too (finding 7919-2).
//
// Without a mouse (lane 72776):
// - The keyboard dropping as the menu takes focus changes the page's height, so only a width change
//   (the phone turned) closes the menu (review 72775, 1).
// - A scroll closes it only after a new press. The finger that opened it may still be down and
//   drifting (72775, 6), and the page can scroll by itself as the keyboard goes.
// - A tap outside an open menu only closes it, as a phone's own menus do. Its mousedown is stopped
//   too: Sort and Account open on that, and a search box takes focus on it (review 72782, 2 and 3).
//   While nothing is on screen yet (`shown` false: IdentityTrackMenu resolving) the tap goes through.
// - The click is heard at once, not from the next frame: a press that renders the page re-arms these
//   closers, and its own click follows within the frame (72782, 2). The click of the tap that opened
//   the menu is already past the window, and a hold's is taken by holdOpensMenu.
export function armMenuClosers(onClose: () => void, shown = true): () => void {
  const touch = window.matchMedia?.("(hover: hover)").matches === false;
  const width = window.innerWidth;
  let pressed = false;
  const inMenu = (e: Event) => !!(e.target as Element | null)?.closest?.("[data-den-menu]");
  const close = () => onClose();
  // In the capture phase, before the page's own click handlers: one that renders the page again
  // re-arms these closers, and the click then found none on the window (72775, 3).
  const onClick = (e: Event) => {
    if (inMenu(e)) return;
    if (touch && shown) {
      e.preventDefault();
      e.stopPropagation();
    }
    onClose();
  };
  const onMouseDown = (e: Event) => {
    if (inMenu(e)) return;
    e.preventDefault();
    e.stopPropagation();
  };
  const onPress = () => {
    pressed = true;
  };
  const onScroll = (e: Event) => {
    // A menu taller than the screen scrolls inside itself.
    if (inMenu(e) || (touch && !pressed)) return;
    onClose();
  };
  const onResize = () => {
    if (touch && window.innerWidth === width) return;
    onClose();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") onClose();
  };
  if (touch) window.addEventListener("click", onClick, true);
  if (touch && shown) window.addEventListener("mousedown", onMouseDown, true);
  // Arm the dismiss listeners on the next frame so the trailing events of the
  // right-click that opened the menu (mouseup/contextmenu) don't instantly close it.
  const raf = requestAnimationFrame(() => {
    if (!touch) window.addEventListener("click", onClick, true);
    window.addEventListener("contextmenu", close);
    window.addEventListener("pointerdown", onPress, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    window.addEventListener("keydown", onKey);
  });
  return () => {
    cancelAnimationFrame(raf);
    window.removeEventListener("click", onClick, true);
    window.removeEventListener("mousedown", onMouseDown, true);
    window.removeEventListener("contextmenu", close);
    window.removeEventListener("pointerdown", onPress, true);
    window.removeEventListener("scroll", onScroll, true);
    window.removeEventListener("resize", onResize);
    window.removeEventListener("keydown", onKey);
  };
}

// Where the menu goes, its size measured. With a mouse its corner sits at the pointer, moved inward
// when it would leave the screen. Without one (x, y) is the finger, and the menu keeps clear of it so
// that a second tap in the same place lands outside (review 72782, 1): under it, else over it, else
// beside it. On a screen with room for none of these it is moved inward as with a mouse, and
// guardSecondTap alone holds the second tap back.
export function placeMenu(x: number, y: number, w: number, h: number): { left: number; top: number } {
  const right = window.innerWidth - w - EDGE;
  const bottom = window.innerHeight - h - EDGE;
  const left = Math.max(EDGE, Math.min(x, right));
  if (window.matchMedia?.("(hover: hover)").matches !== false) return { left, top: Math.max(EDGE, Math.min(y, bottom)) };
  const under = y + FINGER_GAP;
  const over = y - FINGER_GAP - h;
  const top = Math.max(EDGE, Math.min(under, bottom));
  if (under <= bottom) return { left, top };
  if (over >= EDGE) return { left, top: over };
  if (x + FINGER_GAP <= right) return { left: x + FINGER_GAP, top };
  if (x - FINGER_GAP - w >= EDGE) return { left: x - FINGER_GAP - w, top };
  return { left, top };
}

// A lightweight right-click menu for a track — custom (not Base UI) so it's
// reliable. Positioned at the cursor, or clear of the finger, inside the viewport (placeMenu). Mirrors the
// useful slice of Spotify's own track menu.
export function TrackContextMenu({
  track,
  x,
  y,
  onClose,
  removeFrom,
  onRemoved,
  withPlay,
  playFrom,
  playOnly,
}: {
  track: Track;
  x: number;
  y: number;
  onClose: () => void;
  // When set (the track lives in one of the user's own playlists), the menu
  // offers "Remove from this playlist" for the row at `position` (playlist order).
  removeFrom?: { playlistId: string; position: number; copies?: number };
  onRemoved?: () => void;
  // "Play now" (bare track, no context) — the search rows opt in.
  withPlay?: boolean;
  // Play-focused menu (no Save to Liked / Share; Listen on Spotify stays) — the search/day rows use this.
  playOnly?: boolean;
  // Playlists to offer "Play from <name>" for: starts that playlist AT this track, so
  // what follows is the playlist rather than silence. Capped to PLAY_FROM_MAX.
  // `uri`: the id variant that playlist holds, when it differs from `track`'s (finding 71785-6).
  playFrom?: { id: string; name: string; uri?: string }[];
}) {
  const [pending, start] = useTransition();
  const { playOptimistic, refresh } = useNowPlaying();
  const uid = useUid();
  // A Play that succeeded shows the song on the bar when the action returns, then the poll
  // confirms it (NOW_PLAYING_2S.md L1); before, the bar waited for the next poll.
  const playAndShow = (action: () => Promise<{ ok: boolean; error?: string }>) => () =>
    playThenShow(action, (startedAt) => {
      playOptimistic(
        { id: track.id, title: track.title, artist: track.artist, albumImage: track.albumImage ?? null, album: track.album ?? null },
        track.durationMs ?? 0,
        startedAt,
      );
      refresh();
    });

  useEffect(() => armMenuClosers(onClose), [onClose]);

  // The menu closes at once, so a toast says the action is out until its answer replaces it (same
  // id): with nothing on screen a slow "Add to queue" got pressed twice (lane 71787, finding 12).
  function run(
    fn: () => Promise<{ ok: boolean; error?: string }>,
    okMessage: string,
    pendingMessage: string,
    onOk?: () => void,
  ) {
    onClose();
    toast.loading(pendingMessage, okMessage);
    // tabAction: a transport failure (deploy skew, a dropped connection) rejects, and a
    // rejection inside a transition goes to the error boundary instead of a toast.
    start(async () => {
      const r = await tabAction(uid, fn());
      if (r.ok) {
        toast.success(okMessage);
        onOk?.();
      } else {
        toast.error(r.error ?? errors("ER18"), okMessage);
      }
    });
  }

  function share() {
    const url = `https://open.spotify.com/track/${track.id}`;
    navigator.clipboard
      .writeText(url)
      .then(() => toast.success(shell("SH40")))
      .catch(() => toast.error(shell("SH41")));
    onClose();
  }

  // Keep the menu fully on-screen by measuring its real size (it sizes to its content,
  // so this stays correct no matter what the labels are) and placing it by that (placeMenu). useLayoutEffect runs before paint, so there's no flash. The
  // "Queue for <friend>" rows arrive after that, so it is placed again when its size changes
  // (review 72775, 2; lane 72776).
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const place = () => {
      const r = el.getBoundingClientRect();
      const { left, top } = placeMenu(x, y, r.width, r.height);
      setPos((p) => (p.left === left && p.top === top ? p : { left, top }));
    };
    place();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(place);
    ro.observe(el);
    return () => ro.disconnect();
  }, [x, y]);
  // One guard per opening: a new onClose, which each render of Home makes, must not restart its clock.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => guardSecondTap({ x, y }, onClose, ref.current), [x, y]);

  // Menu semantics for the keyboard and screen readers: the first item takes focus when the menu
  // opens, and the arrows, Home and End move it (Escape closes, as before). It had no role, focus
  // stayed behind it, and the arrows did nothing (lane 71787, finding 10).
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
  }, []);
  const onMenuKey = (e: React.KeyboardEvent) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    const items = [...(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? [])];
    if (!items.length) return;
    e.preventDefault();
    e.stopPropagation();
    const i = items.indexOf(document.activeElement as HTMLElement);
    const next =
      e.key === "Home" ? 0
      : e.key === "End" ? items.length - 1
      : e.key === "ArrowDown" ? (i + 1) % items.length
      : i <= 0 ? items.length - 1 : i - 1;
    items[next].focus({ preventScroll: true });
  };

  return (
    <div
      ref={ref}
      role="menu"
      aria-label={track.title}
      onKeyDown={onMenuKey}
      data-den-menu
      className="fixed z-50 w-max max-w-[calc(100vw-1rem)] max-h-[calc(100dvh-16px)] overflow-y-auto overscroll-contain rounded-lg border border-border bg-popover p-1 text-sm shadow-2xl shadow-black/50 ring-1 ring-white/5"
      style={{ left: pos.left, top: pos.top }}
      onClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {withPlay ? (
        <Item
          icon={<Play className="size-4" />}
          label={shell("SH21")}
          disabled={pending}
          onClick={() => run(playAndShow(() => playTrackAction(uid, track.uri)), shell("SH22", { title: track.title }), shell("SH23", { title: track.title }))}
        />
      ) : null}
      {(playFrom ?? []).slice(0, PLAY_FROM_MAX).map((p) => (
        <Item
          key={p.id}
          icon={<ListMusic className="size-4" />}
          label={shell("SH24", { name: p.name })}
          disabled={pending}
          onClick={() =>
            run(playAndShow(() => playFromPlaylistAction(uid, p.id, p.uri ?? track.uri)), shell("SH25", { name: p.name }), shell("SH26", { name: p.name }))
          }
        />
      ))}
      <Item
        icon={<ListPlus className="size-4" />}
        label={shell("SH27")}
        disabled={pending}
        onClick={() => run(() => addToQueueAction(uid, track.uri), shell("SH28"), shell("SH29"))}
      />
      {/* Friends (docs/FRIENDS.md §6): one item per linked friend. */}
      <QueueForFriend>
        {(f) => (
          <Item
            key={f.uid}
            icon={<Send className="size-4" />}
            label={shell("SH30", { name: f.name })}
            disabled={pending}
            onClick={() => run(() => queueForFriendAction(f.uid, { uri: track.uri, title: track.title, artist: track.artist }), shell("SH31", { name: f.name }), shell("SH32"))}
          />
        )}
      </QueueForFriend>
      {playOnly ? null : (
        <Item
          icon={<CirclePlus className="size-4" />}
          label={shell("SH33")}
          disabled={pending}
          // Spotify's own wording for a like (Design guidelines, "Liking a song"; 71779 C2).
          onClick={() => run(() => saveToLikedAction(uid, track.id), shell("SH34"), shell("SH35"))}
        />
      )}
      {removeFrom ? (
        <Item
        icon={<CircleMinus className="size-4" />}
        label={shell("SH36")}
        disabled={pending}
        onClick={() =>
          run(
            () => removeFromPlaylistAction(uid, removeFrom.playlistId, track.uri, removeFrom.position, removeFrom.copies),
            shell("SH37"),
            shell("SH38"),
            () => onRemoved?.(),
          )
        }
        />
      ) : null}
      {playOnly ? null : <Item icon={<ShareIcon />} label={shell("SH39")} onClick={share} />}
      {/* On every menu, playOnly included: each song reaches Spotify from its menu (COMMON.md §3;
          finding 70992-1 on main, e683d0b5; 71779 C2 on this line). Every Track has a Spotify id
          (normTrack drops local files and episodes). */}
      <a
        role="menuitem"
        href={spotifyTrackUrl(track.id)}
        target="_blank"
        rel="noopener noreferrer"
        onClick={onClose}
        className={ITEM_CLASS}
      >
        <span className="text-muted-foreground">
          <ExternalLink className="size-4" />
        </span>
        {shell("SH20")}
      </a>
    </div>
  );
}

// lucide's `Share` with a shorter arrow — its shaft (v13) pokes too far down vs
// Spotify's; trimmed to v9 so the arrow sits cleanly above the box. Same 24×24 grid and
// stroke conventions as the other lucide icons here.
function ShareIcon() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="size-4"
      aria-hidden
    >
      <path d="M8 9H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-2" />
      <path d="m8 6 4-4 4 4" />
      <path d="M12 2v11" />
    </svg>
  );
}

const ITEM_CLASS =
  "flex w-full cursor-pointer items-center gap-2.5 whitespace-nowrap min-h-[44px] rounded-md px-2.5 py-2 text-left text-foreground outline-none sm:min-h-0 transition-colors hover:bg-accent focus-visible:bg-accent disabled:cursor-default disabled:opacity-50";

function Item({
  icon,
  label,
  onClick,
  disabled,
}: {
  icon: ReactNode;
  label: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={onClick}
      className={ITEM_CLASS}
    >
      <span className="text-muted-foreground">{icon}</span>
      {/* "Play from <playlist>" can be wider than a phone's menu: it ends in an ellipsis. */}
      <span className="truncate">{label}</span>
    </button>
  );
}
