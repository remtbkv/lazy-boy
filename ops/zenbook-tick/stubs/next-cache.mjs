// The tick worker bundle's next/cache (build.mjs): no Data Cache outside Vercel, so a cached read
// runs every time, as tests/stubs/next-cache.ts makes it in the suites. Only the deletion expires
// a tag, and the deletion runs in Vercel's daily chores.
export function unstable_cache(fn) {
  return (...args) => fn(...args);
}
export function revalidateTag() {}
export function revalidatePath() {}
