// Lane 71761's stub (brought in by lane 71771 for finding 71761 F2): tests/stubs/next-cache-faithful.ts plus the STALE path of Next 16.2.6's
// unstable_cache (next/dist/server/web/spec-extension/unstable-cache.js:171-200): a stale entry is answered as
// it is and the callback runs again in the background; a callback that throws there is logged with
// `console.error(\`revalidating cache with key: ${invocationKey}\`, err)` (:179-181) and the stale value stays.
// Keys as the faithful stub builds them: the callback's source text, the key parts, JSON.stringify(args).
type Entry = { body: string; tags: string[]; stale: boolean };
const entries = new Map<string, Entry>();
const pending: Promise<unknown>[] = [];

export function unstable_cache<A extends unknown[], R>(
  fn: (...args: A) => Promise<R>,
  keyParts?: string[],
  opts?: { tags?: string[] },
): (...args: A) => Promise<R> {
  const fixedKey = `${fn.toString()}-${Array.isArray(keyParts) && keyParts.join(",")}`;
  return async (...args: A) => {
    const key = `${fixedKey}-${JSON.stringify(args)}`;
    const tags = [...(opts?.tags ?? [])];
    const hit = entries.get(key);
    if (hit) {
      const cached = JSON.parse(hit.body) as R;
      if (hit.stale) {
        pending.push(
          fn(...args)
            .then((value) => {
              entries.set(key, { body: JSON.stringify(value), tags, stale: false });
              return value;
            })
            .catch((err) => {
              console.error(`revalidating cache with key: ${key}`, err);
              return cached;
            }),
        );
      }
      return cached;
    }
    const value = await fn(...args);
    entries.set(key, { body: JSON.stringify(value), tags, stale: false });
    return value;
  };
}

export const __cache = {
  keys: () => [...entries.keys()],
  /** Every entry is past its `revalidate` (24 h for a history segment, db.ts FROZEN_TTL_S). */
  staleAll: () => entries.forEach((e) => (e.stale = true)),
  /** Wait for the background revalidations started so far. */
  settle: async () => void (await Promise.all(pending.splice(0))),
  clear: () => entries.clear(),
};

export function revalidatePath(): void {}
export function revalidateTag(tag: string): void {
  for (const [key, e] of entries) if (e.tags.includes(tag)) entries.delete(key);
}
