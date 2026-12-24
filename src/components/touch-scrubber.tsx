"use client";

import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

// A REAL scrollbar for horizontal strips on touch screens, where the native one is an
// auto-hiding overlay you can't grab (iOS ignores the ::-webkit-scrollbar styling desktop
// uses — and den.css hides those under 640px anyway). A hairline thumb tucked right under
// the strip: drag it right and the strip scrolls right — native scrollbar semantics, the
// mirror of swiping the content, and deliberately so (Rem, 2026-08-12). Tapping the
// hit-strip jumps there. Overlay-scrollbar manners: near invisible at rest, brightening
// while the strip moves or a finger is on it, fading ~0.7s after the last movement — the
// hit area never fades, only the ink. Before the strip is measured, and when the content fits,
// it is an empty box of the same height, so the page under the strip never moves (lane 72746:
// Home's song list dropped 7 px on every phone load). Nothing at all from sm up.
export function TouchScrubber({
  scrollerRef,
  className,
}: {
  scrollerRef: React.RefObject<HTMLDivElement | null>;
  className?: string;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  // Thumb geometry in % of the track, derived from the scroller's real proportions.
  const [thumb, setThumb] = useState<{ left: number; width: number } | null>(null);
  // The drag belongs to the pointer that started it: a second finger grazing the strip
  // mid-drag must neither re-anchor it nor end it (finding 7912-1).
  const drag = useRef<{ id: number; startX: number; startLeft: number } | null>(null);
  const [live, setLive] = useState(false);
  const fade = useRef<ReturnType<typeof setTimeout> | null>(null);
  const poke = () => {
    setLive(true);
    if (fade.current) clearTimeout(fade.current);
    fade.current = setTimeout(() => {
      if (!drag.current) setLive(false);
    }, 700);
  };

  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const update = () => {
      const over = el.scrollWidth - el.clientWidth;
      if (over <= 1) {
        setThumb(null);
        // The track unmounts, so the owner's pointerup never arrives: drop its drag, or
        // every later pointerdown would be refused as a second finger.
        drag.current = null;
        return;
      }
      // Floor the thumb at 16% so a long strip still leaves something grabbable.
      const width = Math.max(16, (el.clientWidth / el.scrollWidth) * 100);
      // Clamped: iOS rubber-band overscroll reports scrollLeft outside [0, over], and an
      // unclamped thumb rode it right out of the tray (Rem's screenshots, 2026-08-13).
      const left = Math.min(100 - width, Math.max(0, (el.scrollLeft / over) * (100 - width)));
      setThumb({ left, width });
    };
    const onScroll = () => {
      update();
      poke();
    };
    update();
    el.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(update);
    ro.observe(el);
    // The box observer misses content growth: "Show more days" adds cards inside a
    // scroller whose box stays the same, so scrollWidth grows unseen. Re-measure when
    // the scroller's children change too (finding 7912-2).
    const mo = new MutationObserver(update);
    mo.observe(el, { childList: true, subtree: true });
    return () => {
      el.removeEventListener("scroll", onScroll);
      ro.disconnect();
      mo.disconnect();
      if (fade.current) clearTimeout(fade.current);
    };
  }, [scrollerRef]);

  if (!thumb) return <div aria-hidden className={cn("h-2 sm:hidden", className)} />;

  const down = (e: React.PointerEvent) => {
    const el = scrollerRef.current;
    const track = trackRef.current;
    if (!el || !track || drag.current) return;
    e.preventDefault();
    track.setPointerCapture(e.pointerId);
    const rect = track.getBoundingClientRect();
    const thumbPx = (thumb.width / 100) * rect.width;
    const usable = rect.width - thumbPx;
    const over = el.scrollWidth - el.clientWidth;
    const thumbLeft = (thumb.left / 100) * rect.width;
    const x = e.clientX - rect.left;
    // The current position can itself sit outside [0, over] mid rubber-band — clamp it
    // so the drag can't START from an overscrolled anchor.
    let startLeft = Math.min(over, Math.max(0, el.scrollLeft));
    if (x < thumbLeft || x > thumbLeft + thumbPx) {
      // Tapped the track: centre the thumb under the finger, then drag from there.
      startLeft =
        usable > 0 ? Math.min(1, Math.max(0, (x - thumbPx / 2) / usable)) * over : 0;
    }
    el.scrollLeft = startLeft;
    drag.current = { id: e.pointerId, startX: e.clientX, startLeft };
    poke();
  };
  const move = (e: React.PointerEvent) => {
    const d = drag.current;
    const el = scrollerRef.current;
    const track = trackRef.current;
    if (!d || d.id !== e.pointerId || !el || !track) return;
    const rect = track.getBoundingClientRect();
    const usable = rect.width - (thumb.width / 100) * rect.width;
    if (usable <= 0) return;
    const over = el.scrollWidth - el.clientWidth;
    // Clamped: an unbounded write lets iOS rubber-band the strip past its ends, dragging
    // blank tray into view (and the thumb out of the track).
    el.scrollLeft = Math.min(
      over,
      Math.max(0, d.startLeft + ((e.clientX - d.startX) / usable) * over),
    );
  };
  const up = (e: React.PointerEvent) => {
    if (drag.current && drag.current.id !== e.pointerId) return;
    drag.current = null;
    poke();
  };

  return (
    <div
      ref={trackRef}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      // h-2 is the touch target, sitting right under the strip; the visible ink is the
      // 3px hairline thumb.
      className={cn("relative h-2 touch-none select-none sm:hidden", className)}
      aria-hidden
    >
      <div
        className={cn(
          "absolute top-1/2 h-[3px] -translate-y-1/2 rounded-full transition-colors duration-300",
          live ? "bg-white/35" : "bg-white/[0.09]",
        )}
        style={{ left: `${thumb.left}%`, width: `${thumb.width}%` }}
      />
    </div>
  );
}
