"use client";

import { net, VIEW } from "./setup";
import { Component, useEffect, useRef, useState, type ReactNode } from "react";
import { AREAS } from "@/lib/copy";
import { lineAt, scan, type Found, type How } from "./scan";
import { SCENES, type Scene } from "./scenes";
import { stage } from "./stage";
import { setGreeting } from "./pages";

// What the editor's page asks of a frame, and what a frame tells it. Both are this origin's, so the
// page calls `window.wording` and the frame posts messages.
export type FrameApi = {
  /** Show these lines with these texts from now on. */
  show: (texts: Record<string, string>) => void;
  /** Put the view in its state again, for a new width. */
  restart: () => void;
};
export type Unseen = { label: string; how: Exclude<How, "text"> };
export type FrameMessage = { from: "wording"; view: string } & (
  | { type: "ready" }
  | { type: "seen"; shown: string[]; unseen: Unseen[]; height: number }
  | { type: "edit"; label: string; rect: { left: number; top: number; width: number; height: number }; font: number }
  | { type: "failed"; error: string }
);
type Post = FrameMessage extends infer M ? (M extends FrameMessage ? Omit<M, "from" | "view"> : never) : never;

const post = (m: Post) => window.parent.postMessage({ from: "wording", view: VIEW, ...m }, window.location.origin);

/** Put new texts in the modules this frame loaded; the next render shows them. */
function setTexts(texts: Record<string, string>): void {
  for (const [label, text] of Object.entries(texts)) {
    for (const a of AREAS) if (label in a.say.entries) a.say.entries[label] = text;
    setGreeting(label, text);
  }
}

// The events a person's hand makes: the frame shows a view in one state, so none reaches the app.
const HAND = [
  ...["pointerdown", "pointerup", "pointermove", "pointerover", "pointerout", "pointerenter", "pointerleave", "mousedown", "mouseup", "mousemove"],
  ...["mouseover", "mouseout", "mouseenter", "mouseleave", "click", "dblclick", "auxclick", "contextmenu", "touchstart", "touchmove", "touchend"],
  ...["keydown", "keyup", "keypress", "focus", "blur", "focusin", "focusout", "scroll", "resize", "submit", "dragstart"],
];

export function Frame({ view, actionIds }: { view: string; actionIds: Record<string, string> }) {
  // The view renders in the browser alone: its text carries marks the server's would not.
  const [run, setRun] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const scene = Object.hasOwn(SCENES, view) ? SCENES[view] : null;

  useEffect(() => {
    net.names = actionIds;
  }, [actionIds]);
  // Once a document: Next hands this component new props when a saved file is rebuilt, and the view
  // stays as it is then.
  useEffect(() => {
    const again = () => {
      setError(null);
      setRun((n) => n + 1);
    };
    const api: FrameApi = {
      show(texts) {
        setTexts(texts);
        again();
      },
      restart: again,
    };
    (window as Window & { wording?: FrameApi }).wording = api;
    again();
    post({ type: "ready" });
    return hand();
  }, []);

  // What is on screen, told to the page whenever it changes.
  useEffect(() => {
    let t: ReturnType<typeof setTimeout>;
    const tell = () => {
      clearTimeout(t);
      t = setTimeout(() => {
        const all = scan();
        const shown = new Set(all.filter((f) => f.how === "text").map((f) => f.label));
        const unseen = new Map(all.filter((f) => f.how !== "text" && !shown.has(f.label)).map((f) => [f.label, f.how as Unseen["how"]]));
        const main = document.querySelector("main");
        const height = Math.ceil(Math.max(document.body.scrollHeight, main ? main.getBoundingClientRect().bottom + window.scrollY : 0));
        post({ type: "seen", shown: [...shown], unseen: [...unseen].map(([label, how]) => ({ label, how })), height });
      }, 250);
    };
    const mo = new MutationObserver(tell);
    mo.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["class", "title", "aria-label", "placeholder"] });
    tell();
    return () => {
      clearTimeout(t);
      mo.disconnect();
    };
  }, []);

  if (run === 0) return null;
  const say = (e: string) => {
    setError(e);
    post({ type: "failed", error: e });
  };
  if (!scene) return <p className="p-6 text-sm">No view is named “{view}”.</p>;
  return (
    <Catch key={run} onError={say}>
      <Play scene={scene} onError={say} />
      {error && <p className="fixed inset-x-0 top-0 z-[100] bg-destructive p-2 text-xs text-white">{error}</p>}
    </Catch>
  );
}

function Play({ scene, onError }: { scene: Scene; onError: (e: string) => void }) {
  const [body] = useState(() => {
    net.actions = { ...scene.actions };
    net.api = { ...scene.api };
    scene.before?.();
    return scene.body;
  });
  const fail = useRef(onError);
  useEffect(() => {
    let live = true;
    void scene.act?.(stage(() => live)).catch((e: Error) => {
      if (live) fail.current(`This view stopped short: ${e.message}.`);
    });
    return () => {
      live = false;
    };
  }, [scene]);
  return body();
}

class Catch extends Component<{ children: ReactNode; onError: (e: string) => void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(e: Error) {
    this.props.onError(`This view failed: ${e.message}`);
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

/** Block a person's events, and turn pointing into an outline and a click into an edit. */
function hand(): () => void {
  const box = document.createElement("div");
  box.style.cssText = "position:fixed;z-index:2147483647;pointer-events:none;display:none;border:1.5px solid #f5b942;border-radius:4px";
  const tag = document.createElement("span");
  tag.style.cssText = "position:absolute;left:-1.5px;bottom:100%;background:#f5b942;color:#111;font:600 11px/16px ui-monospace,monospace;padding:0 5px;border-radius:3px;white-space:nowrap";
  box.append(tag);
  document.documentElement.append(box);

  const bounds = (f: Found) => {
    const l = Math.max(0, Math.min(...f.rects.map((r) => r.left)));
    const t = Math.min(...f.rects.map((r) => r.top));
    const r = Math.min(window.innerWidth, Math.max(...f.rects.map((x) => x.right)));
    const b = Math.max(...f.rects.map((x) => x.bottom));
    return { left: l, top: t, width: Math.max(8, r - l), height: b - t };
  };
  const point = (f: Found | null) => {
    box.style.display = f ? "block" : "none";
    if (!f) return;
    const b = bounds(f);
    Object.assign(box.style, { left: `${b.left - 3}px`, top: `${b.top - 2}px`, width: `${b.width + 6}px`, height: `${b.height + 4}px` });
    tag.textContent = f.how === "text" ? f.label : `${f.label} ${f.how}`;
    tag.style.bottom = b.top < 22 ? "auto" : "100%";
    tag.style.top = b.top < 22 ? "100%" : "auto";
  };
  const on = (e: Event) => {
    if (!e.isTrusted) return;
    e.stopImmediatePropagation();
    if (e.type === "pointermove") point(lineAt((e as PointerEvent).clientX, (e as PointerEvent).clientY));
    if (e.type === "pointerout" && !(e as PointerEvent).relatedTarget) point(null);
    if (e.type === "pointerup" && (e as PointerEvent).button === 0) {
      const f = lineAt((e as PointerEvent).clientX, (e as PointerEvent).clientY);
      point(null);
      if (f) post({ type: "edit", label: f.label, rect: bounds(f), font: parseFloat(getComputedStyle(f.el).fontSize) || 14 });
    }
    if (e.cancelable && !["pointermove", "touchstart", "touchmove"].includes(e.type)) e.preventDefault();
  };
  for (const t of HAND) window.addEventListener(t, on, { capture: true, passive: false });
  const cursor = document.createElement("style");
  // Next's own dev badge and problem overlay stay out of the views; everything can be clicked.
  cursor.textContent = "nextjs-portal{display:none}html *{cursor:pointer!important}";
  document.head.append(cursor);
  return () => {
    for (const t of HAND) window.removeEventListener(t, on, { capture: true });
    box.remove();
    cursor.remove();
  };
}
