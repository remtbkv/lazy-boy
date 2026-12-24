import { Skeleton } from "@/components/ui/skeleton";

// Playlists' own loading UI. Without this, the parent loading.tsx (the Home shape — greeting,
// action pills, day strip, song rows) would be shown here, which is the wrong page. Mirrors the
// PAGE BODY only — stats line + sort, then the 4-up grid — not the header, which the layout
// already renders (a header skeleton here would stack under the real one).
export default function PlaylistsLoading() {
  return (
    <main className="mx-auto w-full max-w-5xl flex-1 px-4 pb-24 pt-7 sm:px-6 sm:pb-24 sm:pt-9">
      <div className="space-y-6">
        {/* Stats line with the sort control inline at its right. */}
        {/* Phone: the stats are three 15px lines there (71px), so the grid starts where the real one does. */}
        <div className="flex items-end justify-between gap-3 sm:items-center">
          <div className="flex h-[71px] min-w-0 flex-col justify-around sm:h-auto">
            <Skeleton className="h-4 w-28 max-w-full rounded sm:w-80" />
            <Skeleton className="h-4 w-36 max-w-full rounded sm:hidden" />
            <Skeleton className="h-4 w-36 max-w-full rounded sm:hidden" />
          </div>
          <Skeleton className="h-7 w-28 shrink-0 rounded" />
        </div>

        {/* 4-up grid. Plain blocks, no card borders — an estimate of the layout, not a
              replica of its chrome. */}
        <ul className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
          {Array.from({ length: 8 }).map((_, i) => (
            <li key={i}>
              <Skeleton className="aspect-square w-full rounded-xl" />
              <Skeleton className="mt-3 h-4 w-2/3 rounded" />
              <Skeleton className="mt-2 h-3 w-1/3 rounded opacity-60" />
            </li>
          ))}
        </ul>
      </div>
    </main>
  );
}
