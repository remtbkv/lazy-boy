import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { SpotifyMark } from "@/components/spotify-mark";

// What notFound() under (app) shows (a link to a deleted playlist, /usage for a non-admin whose
// cookie got past src/proxy.ts, which only a stale cookie of Rem's does; lane 72722's catch-all
// for addresses that match no page was removed in lane 72729, so those get Next's 404): this
// page inside the app's own layout and header. With no not-found.js anywhere, Next's built-in
// "This page could not be found." replaced the whole app shell (lane 71787, finding 8). The copy
// is pending Rem.
export default function AppNotFound() {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-4 pb-24 pt-7 sm:px-6 sm:pb-20 sm:pt-6">
      <div className="space-y-6">
        <div className="flex items-center justify-between gap-3">
          <Link
            href="/playlists"
            className="inline-flex w-fit items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:border-white/25 hover:bg-accent hover:text-foreground"
          >
            <ArrowLeft className="size-4" />
            All playlists
          </Link>
          <SpotifyMark />
        </div>
        <div className="rounded-lg border border-border bg-card p-6 text-center text-sm text-muted-foreground">
          Nothing here. If you followed a link to a playlist, it may have been deleted.
        </div>
      </div>
    </main>
  );
}
