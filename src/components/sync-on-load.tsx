"use client";

import { useEffect } from "react";
import { clearIfSignedOut } from "@/lib/user-storage";
import { useUid } from "@/components/user-context";
import { SyncLoop } from "@/lib/budget/sync-interval";

// Keeps listen-history current automatically: pings POST /api/sync once when
// the app loads, then every 2 minutes while the tab is visible, and again whenever the
// tab regains focus — so opening (or returning to) the site shows plays right up to the
// moment. 2 min comfortably beats a song's length, so an open tab stays effectively
// live. The server (/api/sync) decides whether a sync is actually due, so multiple tabs
// and quick navigations collapse to one Spotify call. Times the app is closed are
// covered by the Zenbook's 2-min timer on /api/cron/sync. Mounted once in the (app) layout.
// The 2 minutes is the budget's normal mode: each reply carries the interval, 5 minutes in
// economy and freeze, and SyncLoop (lib/budget/sync-interval.ts) follows it.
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
        async () => {
          const res = await fetch("/api/sync", { method: "POST" });
          clearIfSignedOut(res, uid);
          return res.ok ? res.json() : null;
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
