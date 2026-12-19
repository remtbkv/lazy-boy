// The songs answer of Home's search box without a sort per keystroke (lane 71793, lane 71782's C9). The set is put
// in recency order once (newest play first, then by name; kept per array, so a new set gets its own order), and a
// query is one pass over that order that splits the hits into exact, prefix and substring titles. No React.
//
// The rows and their order are the ones den-home produced by filtering the set and stable-sorting the hits by
// (tier, newest play, name): within a tier both lists are in recency order, and entries the comparator ties keep the
// set's own order in both, since both sorts are stable.

type Matchable = { name: string; fn: string; plays: { minute: number }[] };

/** Match rank: an exact title beats a title that starts with the query, which beats one that
 *  merely contains it. The library is 5x the size of the history, so without this a typed-out
 *  title can sit below a hundred incidental substring hits — the old index was small enough
 *  for plain recency order to pass for relevance. */
export function tier(hay: string, q: string): number {
  return hay === q ? 0 : hay.startsWith(q) ? 1 : 2;
}

const orders = new WeakMap<object, unknown[]>();

/** `set` newest play first (never played last), then by name; sorted once per array and kept. */
export function recencyOrder<E extends Matchable>(set: E[]): E[] {
  let o = orders.get(set) as E[] | undefined;
  if (!o) {
    o = [...set].sort(
      (a, b) => (b.plays[0]?.minute ?? -1) - (a.plays[0]?.minute ?? -1) || a.name.localeCompare(b.name),
    );
    orders.set(set, o);
  }
  return o;
}

/** Every entry whose folded name contains the folded query `q`: exact titles, then prefixes, then the rest, each
 *  newest play first, then by name. */
export function matchSongs<E extends Matchable>(set: E[], q: string): E[] {
  const t: E[][] = [[], [], []];
  for (const e of recencyOrder(set)) if (e.fn.includes(q)) t[tier(e.fn, q)].push(e);
  return t[0].concat(t[1], t[2]);
}
