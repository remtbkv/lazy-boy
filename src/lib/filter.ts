import { hanFold } from "@/lib/han-fold";

// Forgiving name search; its one caller is the playlists grid. Each
// whitespace-separated token must appear somewhere in the name (order-independent),
// so "old chinese" still matches "older chinese parse" even though the words aren't
// contiguous. Ranking: a contiguous match of the whole query first, then names that
// start with the first token, then the rest.
//
// Han-folded on both sides (han-fold.ts), so a name typed in simplified finds one stored in
// traditional and vice versa — the same fold Home's song/artist search uses.
// JS's trim() and \s leave out U+0085 NEXT LINE, a Unicode White_Space character (finding 70883-1).
const WS = "[\\s\\u0085]";
const EDGE_WS = new RegExp(`^${WS}+|${WS}+$`, "g");
const WS_RUN = new RegExp(`${WS}+`, "g");

export function fuzzyFilter<T>(items: T[], query: string, name: (t: T) => string): T[] {
  const q = hanFold(query.replace(EDGE_WS, ""));
  if (!q) return items;
  const tokens = q.split(WS_RUN).filter(Boolean);
  const first = tokens[0];
  const whole = tokens.join(" ");
  const rank = (it: T) => {
    const n = hanFold(name(it));
    if (n.replace(WS_RUN, " ").includes(whole)) return 0;
    if (n.startsWith(first)) return 1;
    return 2;
  };
  return items
    .filter((it) => {
      const n = hanFold(name(it));
      return tokens.every((t) => n.includes(t));
    })
    .sort((a, b) => rank(a) - rank(b));
}
