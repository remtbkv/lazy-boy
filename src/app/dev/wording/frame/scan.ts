// Finds the copy lines on the page by their marks (marks.ts): in text, and in the attributes that
// hold words a person hears or sees only on hover.
import { marksIn } from "./marks";

export type How = "text" | "hidden" | "placeholder" | "title" | "aria-label" | "alt";
export type Found = { label: string; how: How; el: Element; rects: DOMRect[] };

const ATTRS = ["placeholder", "title", "aria-label", "alt"] as const;

const boxes = (o: Element | Range) => [...o.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5);
const seen = (el: Element) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true });

export function scan(root: Element = document.body): Found[] {
  const out: Found[] = [];
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const opened: { label: string; node: Text; at: number }[] = [];
  for (let n = w.nextNode() as Text | null; n; n = w.nextNode() as Text | null) {
    if (n.parentElement?.closest("script,style")) continue;
    for (const m of marksIn(n.data)) {
      if (m.opens) {
        opened.push({ label: m.label, node: n, at: m.end });
        continue;
      }
      const i = opened.findLastIndex((o) => o.label === m.label);
      if (i < 0) continue;
      const [o] = opened.splice(i, 1);
      const range = document.createRange();
      range.setStart(o.node, o.at);
      range.setEnd(n, m.start);
      const el = range.commonAncestorContainer instanceof Element ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement!;
      const rects = boxes(range);
      out.push({ label: m.label, how: rects.length && seen(el) ? "text" : "hidden", el, rects });
    }
  }
  for (const el of root.querySelectorAll(ATTRS.map((a) => `[${a}]`).join())) {
    for (const how of ATTRS) {
      for (const m of marksIn(el.getAttribute(how) ?? "")) if (m.opens) out.push({ label: m.label, how, el, rects: boxes(el) });
    }
  }
  return out;
}

const area = (f: Found) => f.rects.reduce((n, r) => n + r.width * r.height, 0);
const at = (f: Found, x: number, y: number, slack: number) =>
  f.rects.some((r) => x >= r.left - slack && x <= r.right + slack && y >= r.top - slack && y <= r.bottom + slack);

/** The line under a point: the smallest text there that is on top, else the control's own unseen words. */
export function lineAt(x: number, y: number): Found | null {
  const top = document.elementFromPoint(x, y);
  if (!top) return null;
  const here = scan().filter((f) => f.how !== "hidden" && at(f, x, y, 3) && (top.contains(f.el) || f.el.contains(top)));
  const texts = here.filter((f) => f.how === "text");
  return (texts.length ? texts : here).sort((a, b) => area(a) - area(b))[0] ?? null;
}
