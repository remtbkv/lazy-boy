// Small square album-art thumbnail with a themed music-note fallback. Used by
// the track list (track-list.tsx); Home's song table draws its own art. Spotify's artwork rules (Design
// guidelines, "Using our content"; 71779 C2): 4px corners, and the whole image, never cropped.

"use client";

import { useEffect, useRef, useState } from "react";

export function AlbumThumb({
  src,
  className = "size-10",
}: {
  src?: string | null;
  className?: string;
}) {
  // The src whose load failed (a 404, a dropped connection) shows the note. A new src is not
  // the failed one, so it gets the image again (finding 7416-1).
  const [failed, setFailed] = useState<string | null>(null);
  const ref = useRef<HTMLImageElement | null>(null);

  useEffect(() => {
    // An image that failed before hydration fired its error event before onError was attached, and
    // React does not replay it. Such an image is `complete` with naturalWidth 0 (finding 8581-2).
    const img = ref.current;
    if (src && img?.complete && img.naturalWidth === 0) setFailed(src);
  }, [src]);

  if (src && src !== failed) {
    return (
      <img
        ref={ref}
        src={src}
        alt=""
        loading="lazy"
        onError={() => setFailed(src)}
        className={`${className} shrink-0 rounded-[4px] bg-muted object-contain`}
      />
    );
  }
  return (
    <div
      className={`${className} flex shrink-0 items-center justify-center rounded-[4px] bg-muted text-muted-foreground`}
    >
      <svg viewBox="0 0 24 24" className="size-4" fill="currentColor" fillRule="evenodd" aria-hidden>
        <path d="M6 3h15v15.167a3.5 3.5 0 1 1-3.5-3.5H19V5H8v13.167a3.5 3.5 0 1 1-3.5-3.5H6V3zm0 13.667H4.5a1.5 1.5 0 1 0 1.5 1.5v-1.5zm13 0h-1.5a1.5 1.5 0 1 0 1.5 1.5v-1.5z" />
      </svg>
    </div>
  );
}
