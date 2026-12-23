"use client";

import { clockTime } from "@/lib/format";

// One quiet line when Spotify has the app in a rate-limit cooldown — otherwise a frozen
// Today card next to a live now-playing chip reads as the app being broken (Rem,
// 2026-08-17). The server passes `until` only while the cooldown is ACTIVE (0 otherwise),
// so this stays a pure formatter; the value is capped at ~30 min per probe and renews
// itself for as long as Spotify keeps refusing.
export function RateLimitNotice({ until, tz }: { until: number; tz: number }) {
  if (until <= 0) return null;
  const time = clockTime(until, tz);
  return (
    <p
      // suppressHydrationWarning: clockTime renders local in the browser and shifts the
      // server's UTC by the `tzoffset` cookie (`tz`); a stale cookie still differs, and React
      // then keeps the server's text.
      suppressHydrationWarning
      className="den-home-band shrink-0 text-[13px] sm:text-[0.8125rem] text-muted-foreground"
    >
      Spotify is rate-limiting this app — new plays are held up; next retry ~{time}.
    </p>
  );
}
