import type { Viewport } from "next";
import { headers } from "next/headers";
import { auth } from "@/lib/auth";
import { shell } from "@/lib/copy/shell";
import { requirePageUser } from "@/lib/require-user";
import { UserProvider } from "@/components/user-context";
import { ClearOtherUsers } from "@/components/clear-other-users";
import { CleanProgressWatcher } from "@/components/clean-progress";
import { SyncOnLoad } from "@/components/sync-on-load";
import { TimezoneCookie } from "@/components/timezone-cookie";
import { NowPlayingProvider } from "@/components/now-playing-context";
import { NP_EARLY_SCRIPT } from "@/lib/np-early";
import { ScrollbarHover } from "@/components/scrollbar-hover";
import { MetricsCollector } from "@/components/metrics-collector";
import { DenChrome } from "./chrome";
import "./den.css";

// viewport-fit=cover so the fixed bottom pieces (search island, action sheets) can pad
// themselves with env(safe-area-inset-bottom) instead of sitting under the iOS home
// indicator. interactive-widget: the iOS keyboard historically only PANS the page (the
// layout viewport keeps its height and fixed-bottom elements end up behind the keys);
// resizes-content makes supporting Safaris (18.4+) shrink the layout viewport instead, so
// 100dvh, the locked Home frame and the search pill all land above the keyboard natively.
// Older Safaris ignore it and fall back to the search island's visualViewport lift.
export const viewport: Viewport = {
  themeColor: "#0b0b0e",
  viewportFit: "cover",
  interactiveWidget: "resizes-content",
};

// The chrome lives HERE, not in the pages. A layout persists across navigation between its
// child routes — it is not re-rendered — so the header and its state survive a page change.
//
// It used to be rendered per-page, which meant every navigation unmounted and remounted the
// whole header: the avatar's ring recomputed from scratch (the flash), and the
// NowPlayingProvider remounted and re-ran its poll, so the current song popped back in. None
// of that data can change in the time it takes to switch pages, so none of it should be
// re-fetched or re-derived. Hoisting the provider up here also means one poller for the whole
// app, not one per page view.
//
// Pages bring their own <main> (each route wants different padding and, on Home, a viewport
// lock) — so there's deliberately no shared <main> wrapper here.
export default async function AppLayout({ children }: { children: React.ReactNode }) {
  // The session cookie is pinned to 127.0.0.1, so on `localhost` auth() sees no session and
  // would detour through /login (a full server render) before the root-layout canonicalizer
  // bounces to 127.0.0.1. Skip that: render nothing here and let the canonicalizer jump
  // straight to 127.0.0.1, where the cookie exists and the real page loads. No-op everywhere
  // else (127.0.0.1, the deployed domain).
  const host = (await headers()).get("host") ?? "";
  if (host.startsWith("localhost")) return null;

  // The same gate as every page (a layout is still not a gate: each page gates for itself,
  // SECURITY.md). Its uid is rendered for the browser, which builds every per-user storage
  // name from it (multi-user PLAN §6.2 layer 6).
  const user = await requirePageUser();
  // A second auth() reads no store: the gate's call filled this request's boxes. Name and
  // picture only.
  const session = await auth();
  const name = session?.user?.name ?? shell("SH6");
  const image = session?.user?.image ?? null;

  return (
    <div id="den-root" className="flex min-h-dvh flex-col">
      {/* First, so the player's first request leaves with the HTML, before the JavaScript (np-early.ts). */}
      <script dangerouslySetInnerHTML={{ __html: NP_EARLY_SCRIPT }} />
      <UserProvider uid={user.uid}>
        <ClearOtherUsers />
        <NowPlayingProvider>
          <DenChrome name={name} image={image} />
          {/* BEFORE {children}, deliberately: effects flush in tree order, so the collector's
              setPage must run before the arriving page's own performance.mark effects — after
              them, every soft-nav mark was measured against the OLD view's origin, clamped to
              an exact 0, and pooled into the percentiles (audit 2026-08-19, T2.16). */}
          <MetricsCollector />
          {/* The page, in a box-less wrapper (`contents`: the pages still lay out in #den-root's
              column) that the chrome makes inert while the person's tab choice loads. */}
          <div data-lb-page="" className="contents">
            {children}
          </div>
          <CleanProgressWatcher />
          <SyncOnLoad />
          <TimezoneCookie />
          <ScrollbarHover />
        </NowPlayingProvider>
      </UserProvider>
    </div>
  );
}
