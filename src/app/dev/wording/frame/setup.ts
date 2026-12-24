// What makes a frame of the wording editor safe and still: imported first, before any app module.
// Each copy string carries its label (lib/copy/marker.ts), and nothing leaves the frame: fetches and
// server actions are answered from the scene's sample data, the browser's storage is a Map the frame
// takes with it (the views share an origin with the real app on this computer), and the frame never
// navigates.
import { setMarks } from "@/lib/copy/marker";
import { close, open } from "./marks";

/** A reply that never comes (the view stays on "Working…"), and one that fails on the network. */
export const HANG = Symbol("hang");
export const FAIL = Symbol("fail");
type Reply = unknown;

export const net = {
  /** Server action id → its name, from the frame's page. */
  names: {} as Record<string, string>,
  /** Replies by action name, and by the start of an /api path. */
  actions: {} as Record<string, Reply>,
  api: {} as Record<string, Reply>,
};

export const VIEW = typeof window === "undefined" ? "" : (new URLSearchParams(window.location.search).get("view") ?? "");
/** The frame's signed-in user: one per view, so two frames share no channel, lock or storage name. */
export const UID = `wording-${VIEW}`;

const never = () => new Promise<Response>(() => {});

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, String(v)),
    removeItem: (k) => void m.delete(k),
    clear: () => m.clear(),
  };
}

/** A server action's answer in the form Next's client reads: the result in a one-row RSC body. */
function actionResponse(reply: Reply): Response {
  if (reply === FAIL) return new Response("", { status: 500, headers: { "content-type": "text/plain" } });
  const result = reply === undefined ? '"$undefined"' : JSON.stringify(reply);
  return new Response(`0:{"a":"$@1","f":"","b":"development"}\n1:${result}\n`, { headers: { "content-type": "text/x-component" } });
}

function install(): void {
  setMarks((label) => [open(label), close(label)]);
  for (const name of ["localStorage", "sessionStorage"]) Object.defineProperty(window, name, { value: memoryStorage(), configurable: true });
  Object.defineProperty(window, "indexedDB", { value: undefined, configurable: true });
  navigator.sendBeacon = () => true;
  const real = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    const action = new Headers(init?.headers).get("Next-Action");
    if (action) {
      const reply = net.actions[net.names[action] ?? ""];
      return reply === HANG ? never() : actionResponse(reply);
    }
    if (url.origin === window.location.origin && /^\/(_next|__next|dev\/wording)/.test(url.pathname)) return real(input, init);
    const key = Object.keys(net.api).find((k) => url.pathname.startsWith(k));
    if (!key || net.api[key] === HANG) return never();
    if (net.api[key] === FAIL) throw new TypeError("Failed to fetch");
    return Response.json(net.api[key]);
  };
  // A link or form a view's own script follows stays put. Only a reload is let through: Fast
  // Refresh asks for one when it cannot patch the page.
  const nav = (window as unknown as { navigation?: EventTarget }).navigation;
  nav?.addEventListener("navigate", (e) => {
    const n = e as Event & { navigationType: string; destination: { sameDocument: boolean } };
    if (!n.destination.sameDocument && n.navigationType !== "reload") n.preventDefault();
  });
}

// Once per document: Fast Refresh runs this module again when a copy file changes.
if (typeof window !== "undefined") {
  const w = window as Window & { __wordingReady?: true };
  if (w.__wordingReady) setMarks((label) => [open(label), close(label)]);
  else {
    w.__wordingReady = true;
    install();
  }
}
