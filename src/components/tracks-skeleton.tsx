import { Skeleton } from "@/components/ui/skeleton";

// A playlist's track list while it loads: the sort control's row, the boxed list's column header,
// then rows, each at the height track-list.tsx gives it, so the first song does not move when the
// list lands (it dropped about 70 px on a phone; lane 72746). The route's loading.tsx and the
// playlist page's own Suspense fallback share it.
export function TracksSkeleton() {
  return (
    <div className="space-y-2">
      <div className="flex h-7 items-center justify-end">
        <Skeleton className="h-4 w-16" />
      </div>
      <div className="overflow-hidden rounded-lg border border-border sm:max-h-[calc(100vh-25rem)]">
        <div className="h-[2.0625rem] border-b border-border" />
        {Array.from({ length: 10 }).map((_, i) => (
          <div key={i} className="grid grid-cols-[1.5rem_1fr] items-center gap-3 px-3 py-2">
            <span />
            <div className="flex items-center gap-3">
              <Skeleton className="size-10 rounded" />
              <div className="flex-1 space-y-1.5">
                <Skeleton className="h-3.5 w-1/2" />
                <Skeleton className="h-3 w-1/3" />
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
