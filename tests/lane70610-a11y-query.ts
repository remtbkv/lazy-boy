// Lane 70610 (finding 70529-10), copied from lane 70529's tests/a11y-query.ts (all()'s comma expression made a block for lint): a small by-role / by-name query over react-dom/server static markup, standing in for
// @testing-library's getByRole, which this repo does not have (no jsdom, no testing-library, and the
// lane may not install packages). It parses the well-formed HTML React's renderToStaticMarkup emits,
// maps elements to their implicit ARIA role (HTML-AAM), and computes the accessible name in accname
// order for the cases the app uses: aria-labelledby, aria-label, a <label for>/wrapping label (form
// controls), subtree text with aria-hidden="true" subtrees dropped and <img alt> counted (buttons,
// links), then title, then placeholder (text inputs).
export type Node = { tag: string; attrs: Record<string, string>; children: (Node | string)[]; parent: Node | null };

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#x27": "'", "#39": "'", nbsp: " " };
const decode = (s: string) =>
  s.replace(/&(#x?[0-9a-fA-F]+|\w+);/g, (m, e: string) => {
    if (e in ENT) return ENT[e];
    if (e.startsWith("#x")) return String.fromCodePoint(parseInt(e.slice(2), 16));
    if (e.startsWith("#")) return String.fromCodePoint(parseInt(e.slice(1), 10));
    return m;
  });

export function parse(html: string): Node {
  const root: Node = { tag: "#root", attrs: {}, children: [], parent: null };
  let cur = root;
  const re = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)((?:\s+[^\s=>\/]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    if (m[0].startsWith("<!--")) continue;
    if (m[1]) {
      const tag = m[1].toLowerCase();
      let n: Node | null = cur;
      while (n && n.tag !== tag) n = n.parent;
      if (n && n.parent) cur = n.parent;
      continue;
    }
    if (m[2]) {
      const attrs: Record<string, string> = {};
      const are = /([^\s=]+)(?:="([^"]*)")?/g;
      let a: RegExpExecArray | null;
      while ((a = are.exec(m[3] ?? ""))) attrs[a[1].toLowerCase()] = decode(a[2] ?? "");
      const node: Node = { tag: m[2].toLowerCase(), attrs, children: [], parent: cur };
      cur.children.push(node);
      if (!VOID.has(node.tag) && !m[4]) cur = node;
      continue;
    }
    if (m[5]) cur.children.push(decode(m[5]));
  }
  return root;
}

export function all(root: Node): Node[] {
  const out: Node[] = [];
  const go = (n: Node) => {
    for (const c of n.children)
      if (typeof c !== "string") {
        out.push(c);
        go(c);
      }
  };
  go(root);
  return out;
}

export function role(n: Node): string | null {
  if (n.attrs.role) return n.attrs.role.split(/\s+/)[0];
  switch (n.tag) {
    case "button":
      return "button";
    case "a":
      return "href" in n.attrs ? "link" : null;
    case "textarea":
      return "textbox";
    case "select":
      return "combobox";
    case "img":
      return n.attrs.alt === "" ? "presentation" : "img";
    case "nav":
      return "navigation";
    case "dialog":
      return "dialog";
    case "input": {
      const t = (n.attrs.type ?? "text").toLowerCase();
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (t === "search") return "searchbox";
      if (t === "button" || t === "submit" || t === "reset") return "button";
      if (t === "hidden") return null;
      return "textbox";
    }
  }
  return null;
}

const isHidden = (n: Node) => n.attrs["aria-hidden"] === "true" || "hidden" in n.attrs;

function text(n: Node | string, root: Node): string {
  if (typeof n === "string") return n;
  if (isHidden(n)) return "";
  if (n.tag === "img") return n.attrs.alt ?? "";
  if (n.attrs["aria-label"]) return n.attrs["aria-label"];
  const inner = n.children.map((c) => text(c, root)).join("");
  // Block-level boxes are separated by a space in the name, as browsers (and dom-accessibility-api
  // under jsdom's default stylesheet) do; inline ones run together.
  return BLOCK.has(n.tag) ? ` ${inner} ` : inner;
}

const BLOCK = new Set(["p", "div", "li", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6", "section", "header", "footer", "nav", "main", "table", "tr", "td", "th"]);

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

export function name(n: Node, root: Node): string {
  const by = n.attrs["aria-labelledby"];
  if (by) {
    const nodes = all(root);
    return squash(
      by
        .split(/\s+/)
        .map((id) => nodes.find((x) => x.attrs.id === id))
        .map((x) => (x ? text(x, root) : ""))
        .join(" "),
    );
  }
  if (n.attrs["aria-label"]?.trim()) return squash(n.attrs["aria-label"]);
  const r = role(n);
  if (n.tag === "input" || n.tag === "textarea" || n.tag === "select") {
    const id = n.attrs.id;
    const nodes = all(root);
    const lab = (id && nodes.find((x) => x.tag === "label" && x.attrs.for === id)) || ancestor(n, "label");
    if (lab) return squash(text(lab, root));
    return squash(n.attrs.title ?? n.attrs.placeholder ?? "");
  }
  if (r === "button" || r === "link" || r === "tab" || r === "menuitem" || r === "checkbox" || r === "option") {
    const t = squash(n.children.map((c) => text(c, root)).join(""));
    if (t) return t;
  }
  if (n.tag === "img") return squash(n.attrs.alt ?? "");
  return squash(n.attrs.title ?? "");
}

function ancestor(n: Node, tag: string): Node | null {
  let p = n.parent;
  while (p && p.tag !== tag) p = p.parent;
  return p;
}

/** Every element of `r` with its computed name, for failure messages. */
export function roles(root: Node, r: string): { name: string; node: Node }[] {
  return all(root)
    .filter((n) => role(n) === r && !hiddenUp(n))
    .map((node) => ({ name: name(node, root), node }));
}

function hiddenUp(n: Node): boolean {
  for (let p: Node | null = n; p; p = p.parent) if (isHidden(p)) return true;
  return false;
}

/** getByRole: exactly one element of role `r` whose name matches; throws with the list otherwise. */
export function getByRole(root: Node, r: string, opts: { name: string | RegExp }): Node {
  const list = roles(root, r);
  const hit = list.filter((x) => (typeof opts.name === "string" ? x.name === opts.name : opts.name.test(x.name)));
  if (hit.length !== 1)
    throw new Error(
      `getByRole(${r}, ${String(opts.name)}): ${hit.length} matches. ${r} elements: ${JSON.stringify(list.map((x) => x.name))}`,
    );
  return hit[0].node;
}
