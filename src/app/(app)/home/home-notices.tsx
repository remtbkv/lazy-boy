"use client";

import { useEffect, useRef, useState } from "react";
import { homeLines, latestHomeStatus, subscribeHomeStatus, type HomeStatus } from "@/lib/home-status";
import type { DayZone } from "@/lib/play-day";
import { CaptureHealthNotice } from "./capture-health-notice";
import { RateLimitNotice } from "./rate-limit-notice";

/** The two lines Home shows, from the page's render and then from each /api/sync reply
 *  (lib/home-status.ts): the rate-limit line goes when its cooldown runs out, and either line
 *  appears or clears with the next reply (lane 71787, finding 3). The first render uses the
 *  server's clock (`renderedAt`), so it matches the server's markup. */
export function useHomeLines(status: HomeStatus, renderedAt: number) {
  const [view, setView] = useState(() => homeLines(status, renderedAt));
  const last = useRef(status);

  useEffect(
    () =>
      subscribeHomeStatus(() => {
        const s = latestHomeStatus();
        if (!s) return;
        last.current = s;
        setView(homeLines(s, Date.now()));
      }),
    [],
  );

  // The cooldown's end: the rate-limit line goes, and the capture line it held back shows.
  useEffect(() => {
    if (view.until <= 0) return;
    const t = setTimeout(() => setView(homeLines(last.current, Date.now())), Math.max(0, view.until - Date.now()) + 50);
    return () => clearTimeout(t);
  }, [view.until]);

  return view;
}

export function HomeNotices({
  status,
  renderedAt,
  tz,
  admin,
}: {
  status: HomeStatus;
  renderedAt: number;
  /** The user's zone for the cooldown's clock time (rate-limit-notice.tsx). */
  tz: DayZone;
  admin: boolean;
}) {
  const { until, health } = useHomeLines(status, renderedAt);
  return (
    <>
      <RateLimitNotice until={until} tz={tz} />
      {/* While Spotify's cooldown holds, the line above already says why nothing is landing. */}
      <CaptureHealthNotice health={health} admin={admin} />
    </>
  );
}
