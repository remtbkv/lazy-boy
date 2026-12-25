"use client";

import { useEffect } from "react";
import { clearIfSignedOut, pageUserHeader } from "@/lib/user-storage";
import { useUid } from "@/components/user-context";
import { SyncLoop } from "@/lib/budget/sync-interval";
import { noteStatusReply } from "@/lib/home-status";

// Keeps listen-history current automatically: pings POST /api/sync once when the app loads,
// again whenever the tab regains focus, and every 2 minutes while the tab is visible. The load
// and the return carry `x-sync: load`: the server then probes the player and harvests a track
// change it has not stored yet, so opening (or returning to) the site shows plays right up to
// the moment. The 2-minute timer carries `x-sync: timer` and does nothing while the cron's ticks
// run; it stands in for them only when none has run in 5 minutes (/api/sync, multi-user PLAN
// §7.6). Times the app is closed are the cron's (/api/cron/sync). Mounted once in the (app)
// layout. The 2 minutes is the budget's normal mode: each reply carries the interval, 5 minutes
// in economy and freeze, and SyncLoop (lib/budget/sync-interval.ts) follows it. While ticks run,
// a timer reply's `timerMs` puts the next timer post 10 minutes out (lane 71734 R6).
// One loop per tab, at module scope: StrictMode's dev remount (cleanup, then the effect again in
// the same commit) reuses the running loop instead of starting a second one that POSTs at once
// (finding 70155-6). A real unmount stops it once no mount has come back by the next task.
let tab: { uid: string; loop: SyncLoop; mounts: number } | null = null;

export function SyncOnLoad() {
  const uid = useUid();
  useEffect(() => {
    if (tab?.uid !== uid) {
      tab?.loop.stop();
      const loop = new SyncLoop(
        async (kind) => {
          const res = await fetch("/api/sync", { method: "POST", headers: { "x-sync": kind, ...pageUserHeader(uid) } });
          clearIfSignedOut(res, uid);
          const body: unknown = res.ok ? await res.json() : null;
          noteStatusReply(body); // Home's status lines follow each reply (lib/home-status.ts)
          return body;
        },
        () => document.visibilityState === "visible",
      );
      tab = { uid, loop, mounts: 0 };
      loop.start(); // immediate, so a fresh open catches up right away
    }
    const mine = tab;
    mine.mounts++;
    const onVisibility = () => mine.loop.focus();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      mine.mounts--;
      document.removeEventListener("visibilitychange", onVisibility);
      setTimeout(() => {
        if (mine.mounts > 0 || tab !== mine) return;
        mine.loop.stop();
        tab = null;
      }, 0);
    };
  }, [uid]);
  return null;
}
