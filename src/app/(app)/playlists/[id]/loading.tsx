import { ArrowLeft } from "lucide-react";
import { TracksSkeleton } from "@/components/tracks-skeleton";
import { Skeleton } from "@/components/ui/skeleton";
import { playlist } from "@/lib/copy/playlist";

// Shown the instant a playlist link is clicked, so navigation feels immediate instead of
// frozen while the server renders from the cache. Mirrors the detail page's layout (back
// link, cover + title, track rows) so the swap to real content doesn't jump.
export default function Loading() {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-4 pb-24 pt-7 sm:px-6 sm:pb-6 sm:pt-6">
      <div className="space-y-6">
        <span className="inline-flex w-fit items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 text-sm text-muted-foreground">
          <ArrowLeft className="size-4" />
          {playlist("PD1")}
        </span>

        <div className="flex flex-col gap-6 sm:flex-row sm:items-end">
          <Skeleton className="size-40 shrink-0 rounded-lg" />
          {/* The name, then the track count and the length on a line each. */}
          <div className="min-w-0 flex-1">
            <Skeleton className="h-9 w-1/2" />
            <Skeleton className="mt-2 h-4 w-20" />
            <Skeleton className="mt-1.5 h-4 w-16" />
          </div>
        </div>

        <TracksSkeleton />
      </div>
    </main>
  );
}
