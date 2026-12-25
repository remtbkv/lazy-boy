"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { SearchIcon, Undo2, X } from "lucide-react";
import { SpotifyMark } from "@/components/spotify-mark";
import { cn } from "@/lib/utils";
import { shell } from "@/lib/copy/shell";

// A centered search "island" pinned to the bottom of the screen — brought back from the
// live app, restyled. It sits below the content (the page reserves room
// so it never overlaps the list/grid), which also signals you've reached the bottom.
// `children` is an optional trailing control tucked inside the pill (Home passes the
// songs/artists switch). On phones it owns the bottom edge (full-width, since thumbs
// don't hover), padded past the iOS home indicator.
//
// On a scrolling page it retreats DOWNWARD off-screen as you scroll down and returns as
// you scroll UP — direction-tracked (an accumulator over scroll deltas), not
// distance-from-top, so it comes back anywhere in the page, not only near the top (Rem,
// 2026-08-12: "it should show up as soon as you start scrolling up"). The travel is
// still driven 1:1 off the deltas, so it glides with the scroll instead of toggling.
// Home never scrolls on desktop, so scrollY stays 0 there and the island stays put.
//
// TOP_LOCK keeps it pinned within the first few px (no twitching at rest at the top);
// SLIDE is the scroll distance that walks it fully off / fully back.
const TOP_LOCK = 48;
const SLIDE = 200;

export function SearchIsland({
  query,
  onQuery,
  onFocus,
  onFocusChange,
  onKeyboardChange,
  stayDocked,
  headerLogo,
  placeholder,
  children,
}: {
  query: string;
  onQuery: (v: string) => void;
  /** Fired when the input takes focus — Home uses it to start fetching its search index
   *  before the first character is typed. */
  onFocus?: () => void;
  /** Focus state, debounced past the blur grace window — Home derives its phone
   *  search MODE (bands hidden, un-docking, exit) from this. Deliberately laggy:
   *  a tap on the pill's own controls must not shift the layout mid-tap. */
  onFocusChange?: (focused: boolean) => void;
  /** Focus state, IMMEDIATE — the keyboard-height driver. The box expansion must start
   *  the same frame the keyboard starts leaving; riding the 180ms blur grace put a dead
   *  pause between the checkmark and the songs arriving (Rem's recording, 2026-08-13). */
  onKeyboardChange?: (up: boolean) => void;
  /** Keep the pill top-docked beyond focus (Home passes its search-mode flag): after a
   *  scroll-dismissed keyboard the pill and Cancel must stay at the top while a query
   *  stands. Pages without a search mode (Playlists) leave this unset — focus-only. */
  stayDocked?: boolean;
  /** Show Spotify's logo under the header while the pill covers the one in it (Playlists). Home
   *  leaves this unset: its search mode folds the whole header away and places the logo itself. */
  headerLogo?: boolean;
  placeholder: string;
  children?: React.ReactNode;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [progress, setProgress] = useState(0); // 0 = docked, 1 = fully off-screen

  useEffect(() => {
    let raf = 0;
    let last = window.scrollY || document.documentElement.scrollTop || 0;
    const read = () => {
      raf = 0;
      const y = Math.max(0, window.scrollY || document.documentElement.scrollTop || 0);
      const dy = y - last;
      last = y;
      setProgress((p) => (y <= TOP_LOCK ? 0 : Math.min(1, Math.max(0, p + dy / SLIDE))));
    };
    const onScroll = () => {
      // Coalesce to one read per frame so the transform lands with the paint — this is what
      // keeps it glued to the scroll instead of lagging behind it.
      if (!raf) raf = requestAnimationFrame(read);
    };
    read();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
    };
  }, []);

  // Travel = the pill's own height + its bottom offset + a little slack for the shadow, so
  // at progress 1 nothing (not even the glow) is left peeking above the viewport edge.
  // The offset is read from the computed style (transform-independent) because it differs
  // per breakpoint now. Measured once on mount rather than read during render.
  const [travel, setTravel] = useState(92);
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const h = el.getBoundingClientRect().height;
    const bottom = parseFloat(getComputedStyle(el).bottom) || 20;
    if (h) setTravel(h + bottom + 28); // + shadow slack
  }, []);

  // The phone keyboard. A bottom-anchored input under a rising keyboard proved unfixable
  // across browsers (Rem's recordings, 2026-08-13): Safari honours the layout's
  // interactive-widget=resizes-content hint and shrinks the page; Brave iOS ignores it and
  // just pans, leaving the pill behind the keys and the typing invisible; a JS
  // visualViewport lift double-applied wherever the hint DID work. So the pill stops
  // fighting the keyboard: while the input is FOCUSED on a phone it docks to the TOP of
  // the screen — the one edge no keyboard covers — over the header (z-50), and drops back
  // to the bottom on blur. Same element, CSS-only move, so focus never breaks. Desktop
  // never moves.
  const [focused, setFocused] = useState(false);
  // Blur drops the pill back down only after a beat: a tap on the pill's own trailing
  // control (Home's songs/artists switch) blurs the input first, and an instant
  // relocation would move the button out from under the finger before the tap lands.
  const blurTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const focusIn = () => {
    if (blurTimer.current) clearTimeout(blurTimer.current);
    setFocused(true);
    onFocusChange?.(true);
    onKeyboardChange?.(true);
    // Cancel Safari's focus pan. iOS decides how far to scroll the page to "reveal" the
    // focused input around the moment the keyboard rises; even with the pill already
    // docked top, it can still pan to the input's previous bottom position (seen on the
    // iOS 26.5 Simulator, 2026-08-13) — which shoves the top of the page, pill included,
    // out of view. Repeatedly re-pinning scroll through the keyboard's rise window keeps
    // the page anchored; the loop is ~700ms of no-op rAF calls, then gone. Anchored where the
    // page was at the tap, on every page (Rem's call Q6 A, Dec 23, 2026, 7912-3): pinning to
    // the top jumped a scrolled Playlists grid back to its first row.
    if (window.matchMedia("(max-width: 639.98px)").matches) {
      const until = performance.now() + 700;
      const x = window.scrollX;
      const y = window.scrollY;
      const pin = () => {
        window.scrollTo(x, y);
        if (performance.now() < until) requestAnimationFrame(pin);
      };
      requestAnimationFrame(pin);
    }
  };
  const focusOut = () => {
    if (blurTimer.current) clearTimeout(blurTimer.current);
    // The keyboard is leaving NOW — the height driver must know now.
    onKeyboardChange?.(false);
    blurTimer.current = setTimeout(() => {
      setFocused(false);
      onFocusChange?.(false);
    }, 180);
  };
  // Cancel (phone, while docked top): out of search entirely, in one tap — clear the
  // query, drop the keyboard, un-dock. Immediate, no blur grace: this IS the exit.
  const cancel = () => {
    if (blurTimer.current) clearTimeout(blurTimer.current);
    inputRef.current?.blur();
    setFocused(false);
    onFocusChange?.(false);
    onKeyboardChange?.(false);
    onQuery("");
  };
  useEffect(
    () => () => {
      if (blurTimer.current) clearTimeout(blurTimer.current);
    },
    [],
  );
  const phone = useSyncExternalStore(
    (cb) => {
      const mq = window.matchMedia("(max-width: 639.98px)");
      mq.addEventListener("change", cb);
      return () => mq.removeEventListener("change", cb);
    },
    () => window.matchMedia("(max-width: 639.98px)").matches,
    () => false,
  );
  // Docked while focused, and — where the page runs a search mode — for the whole mode:
  // scroll-dismissing the keyboard to browse results must leave the pill (and Cancel) at
  // the top, or the exit affordance vanishes mid-search (seen in the Simulator run,
  // 2026-08-13).
  const topDocked = phone && (focused || !!stayDocked);

  return (
    <div
      ref={wrapRef}
      style={{
        // Top-docked: no hide-travel either — the scroll deltas Safari's focus pan fires
        // must not walk the pill around while someone is typing in it.
        transform: topDocked ? undefined : `translate3d(0, ${progress * travel}px, 0)`,
        willChange: "transform",
      }}
      className={cn(
        "pointer-events-none fixed inset-x-0 flex justify-center px-4",
        topDocked
          ? "top-2 z-50"
          : "bottom-[calc(env(safe-area-inset-bottom)+0.75rem)] z-30 sm:bottom-5",
      )}
    >
      {/* The docked pill covers the header's Spotify logo, so the same row Home's phone search shows
          hangs under the header for as long as that lasts (Developer Policy II.4.1; lane 72785). The
          backdrop starts at the screen's top (the wrapper is at top-2), since a scrolled page has slid
          the header away: 4rem + 1px is the header's box, and the page makes room for the 3.5rem under
          it (playlists-grid.tsx). In the page before then, undisplayed, so the file is loaded when
          search opens. */}
      {headerLogo ? (
        <div
          data-search-logo={topDocked ? "" : undefined}
          className={
            topDocked
              ? "pointer-events-auto absolute inset-x-0 -top-2 flex h-[calc(7.5rem+1px)] items-center justify-end border-b border-border/70 bg-background/70 px-4 pt-[calc(4rem+1px)] backdrop-blur-xl"
              : "hidden"
          }
        >
          <SpotifyMark />
        </div>
      ) : null}
      {/* A fixed height (not padding-derived) so the pill is the same on both pages — Home's
          trailing switch would otherwise make it taller than the Playlists one. Desktop sizes
          ride den.css's --pill-u: 44px tall with an 18-unit field on a 13" laptop, growing with
          the screen up to a 15" laptop and only a little after (Rem, Dec 22: "very small, very
          unnoticeable" on the 13"). Phones: full width (minus the page gutter), since
          a fixed-width input would overflow a 390px screen once the trailing switch is in —
          and h-12 there: at the phone's 85% scale h-10 landed a too-thin ~34px bar.
          min-w-0 is load-bearing: without it the pill's content minimum overflowed the
          gutter and ran the pill into the screen edges (Rem's screenshot, 2026-08-13) —
          with it the pill's edges sit exactly on the page gutters, aligned with the boxes
          below.
          Liquid glass, so it reads over any background (Rem: on a computer the background
          "could be anything", bright playlist art included): a translucent fill over a blurred,
          saturated and slightly dimmed backdrop, a light hairline border, a top highlight inside
          and a soft drop shadow under it. */}
      <div className="pointer-events-auto flex h-[48px] w-full min-w-0 items-center gap-2 rounded-full border border-white/[0.16] bg-[rgb(28_28_36/0.72)] pl-4 pr-2 shadow-[inset_0_1px_0_rgb(255_255_255/0.16),inset_0_-1px_0_rgb(255_255_255/0.04),0_12px_36px_-8px_rgb(0_0_0/0.7),0_2px_10px_rgb(0_0_0/0.35)] backdrop-blur-xl backdrop-brightness-75 backdrop-saturate-[1.8] sm:h-[calc(2.75*var(--pill-u))] sm:w-auto sm:gap-[calc(0.625*var(--pill-u))] sm:pr-[calc(0.375*var(--pill-u))] sm:pl-[calc(1.125*var(--pill-u))]">
        {/* Full-strength ink: the one thing in the pill that should read at a glance as
            "this is the search". Everything else stays muted. */}
        <SearchIcon className="size-4 shrink-0 text-foreground sm:size-[calc(1.125*var(--pill-u))]" />
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => onQuery(e.target.value)}
          // NOT docked on pointerdown: moving the input out from under the finger before
          // touchend makes iOS drop the click, so focus never lands and the keyboard
          // never rises (iOS 26.5 Simulator, 2026-08-13). The dock happens at focus; the
          // scroll-pin loop in focusIn is what cancels Safari's pan to the old spot.
          onFocus={() => {
            focusIn();
            onFocus?.();
          }}
          onBlur={focusOut}
          placeholder={placeholder}
          aria-label={placeholder}
          // 16px on the phone, non-negotiable: iOS ZOOMS the whole page when a focused
          // input's font-size is under 16px, and that zoom is what kept throwing the pill
          // out of view no matter where it was docked (Rem, 2026-08-13 — "based on how the
          // zoom works"). At the phone's 85% root scale text-sm is ~12px, so this must be
          // a raw px size, not a rem class.
          // h-full so WebKit centres the text in the pill's height — as a bare line box
          // the placeholder sat visibly low in the h-12 pill (Rem, 2026-08-13).
          className="h-full min-w-0 flex-1 bg-transparent text-[16px] outline-none placeholder:text-foreground/70 sm:w-[calc(18*var(--pill-u))] sm:flex-none sm:text-[length:calc(0.9375*var(--pill-u))]"
        />
        {query ? (
          <button
            type="button"
            aria-label={shell("SH9")}
            // Clear the TEXT, stay in the search: without the refocus, emptying the query
            // with the keyboard already dismissed ended the whole search mode — a mistype
            // eraser was acting as an exit (Rem, 2026-08-13). The exit is the return
            // arrow; this just resets the field and brings the keyboard back to retype.
            onClick={() => {
              onQuery("");
              inputRef.current?.focus();
            }}
            // Phone: the 44px target takes up the gaps beside it (max-sm:-mx-2), and the exit below the
            // pill's end padding, so the field gets the room: at 360px it was 54px, about six letters. The
            // exit leaves its left gap: on Playlists the two are neighbors and would overlap.
            className="flex size-6 min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-full text-foreground/70 transition-colors max-sm:-mx-2 hover:bg-muted hover:text-foreground sm:min-h-0 sm:min-w-0"
          >
            <X className="size-3.5" />
          </button>
        ) : null}
        {children}
        {topDocked ? (
          // The exit — INSIDE the pill at its right end (the pill spans the content
          // gutters, so an outside control would misalign it), bare icon, no box of its
          // own. A return arrow: "put this back, we're done here." Quiet gray like the
          // other pill furniture.
          <button
            type="button"
            aria-label={shell("SH10")}
            onClick={cancel}
            className="flex size-8 min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors max-sm:-mr-2 active:text-foreground sm:min-h-0 sm:min-w-0"
          >
            <Undo2 className="size-4" />
          </button>
        ) : null}
      </div>
    </div>
  );
}
