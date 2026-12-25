// Lane 0780: what a tab does when the server says its page's user is not the one signed in here now
// (lib/tab-user.ts). It reloads, says so once on the page after, and hands the caller nothing to show.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UserProvider, useUid } from "@/components/user-context";
import { tabAction } from "@/lib/tab-action";
import { clearIfSignedOut, leaveForAnotherUser, nameRouterFetches, OTHER_USER_HEADER, OTHER_USER_LINE, takeSwitched } from "@/lib/user-storage";

const A = "userAuserAus";
const reload = vi.fn();
const assign = vi.fn();

function storage() {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    key: (i: number) => [...m.keys()][i] ?? null,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

beforeEach(() => {
  reload.mockClear();
  assign.mockClear();
  vi.stubGlobal("sessionStorage", storage());
  vi.stubGlobal("localStorage", storage());
  vi.stubGlobal("location", { reload, assign });
});
afterEach(() => vi.unstubAllGlobals());

const settled = (p: Promise<unknown>) =>
  Promise.race([p.then(() => true), new Promise((r) => setTimeout(() => r(false), 20))]);

describe("tabAction", () => {
  it("a refusal for another account reloads the tab and never answers, so no caller shows an error", async () => {
    const p = tabAction(A, Promise.resolve({ ok: false as const, error: OTHER_USER_LINE, stale: true as const }));
    expect(await settled(p)).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("any other answer, and a dropped connection, reach the caller as before", async () => {
    expect(await tabAction(A, Promise.resolve({ ok: true, count: 3 }))).toEqual({ ok: true, count: 3 });
    expect(await tabAction(A, Promise.resolve({ ok: false, error: "No active device" }))).toEqual({ ok: false, error: "No active device" });
    expect(await tabAction(A, Promise.reject(new Error("network")))).toMatchObject({ ok: false });
    expect(reload).not.toHaveBeenCalled();
  });
});

describe("the layout rendered again in place for B (router.refresh, or an action's reply)", () => {
  it("the tab still names A, so its calls are refused, and it reloads", async () => {
    const doc = Object.defineProperties(new EventTarget(), { activeElement: { value: null }, body: { value: null } });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("window", { document: doc, HTMLIFrameElement: class {}, addEventListener: () => {}, removeEventListener: () => {} });
    const root = createRoot({ nodeType: 1, tagName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: doc, textContent: "", addEventListener: () => {}, removeEventListener: () => {} } as unknown as Element);
    let named = "";
    const Probe = () => {
      named = useUid();
      return null;
    };
    // A new Probe element each time, as a server render gives, so it runs again.
    const render = (uid: string) =>
      act(async () => root.render(createElement(UserProvider, { uid } as Parameters<typeof UserProvider>[0], createElement(Probe))));
    await render(A);
    await render(A);
    expect(reload).not.toHaveBeenCalled();
    await render("userBuserBus");
    expect(named).toBe(A);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(takeSwitched()).toBe(true);
    await act(async () => root.unmount());
    // The shell gone (the legal pages have none) and rendered afresh for B, in the same document: Next still
    // holds A's pages for Back, and one of them would act as B under B's name.
    reload.mockClear();
    const again = createRoot({ nodeType: 1, tagName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: doc, textContent: "", addEventListener: () => {}, removeEventListener: () => {} } as unknown as Element);
    await act(async () => again.render(createElement(UserProvider, { uid: "userBuserBus" } as Parameters<typeof UserProvider>[0], createElement(Probe))));
    expect(named).toBe(A);
    expect(reload).toHaveBeenCalledTimes(1);
    await act(async () => again.unmount());
  });
});

describe("what Next's router fetches names the tab's user", () => {
  it("a page and an action carry it beside Next's own headers; any other fetch goes out untouched", async () => {
    const sent: [unknown, RequestInit | undefined][] = [];
    const w = { fetch: (async (i: unknown, init?: RequestInit) => (sent.push([i, init]), new Response())) as typeof fetch };
    nameRouterFetches(w, A);
    const other = { headers: { accept: "text/html" } };
    await w.fetch("/playlists/x", { headers: { rsc: "1", "next-url": "/home" }, credentials: "same-origin" });
    await w.fetch("/home", { method: "POST", headers: { "next-action": "id" } });
    await w.fetch("/api/build", other);
    await w.fetch("/api/build");
    const h = (i: number) => Object.fromEntries(sent[i][1]!.headers as Headers);
    expect(h(0)).toEqual({ rsc: "1", "next-url": "/home", "x-lb-page-user": A });
    expect(sent[0][1]!.credentials).toBe("same-origin");
    expect(h(1)).toEqual({ "next-action": "id", "x-lb-page-user": A });
    expect(sent[2][1]).toBe(other);
    expect(sent[3][1]).toBeUndefined();
  });
});

describe("clearIfSignedOut", () => {
  const res = (status: number, header?: string) => ({ status, headers: { get: (n: string) => (n === header ? "1" : null) } });

  it("the 409 that names another user reloads the tab; it does not go to sign-in", () => {
    clearIfSignedOut(res(409, OTHER_USER_HEADER), A);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(assign).not.toHaveBeenCalled();
  });

  it("a 409 without the app's header does nothing", () => {
    clearIfSignedOut(res(409), A);
    expect(reload).not.toHaveBeenCalled();
  });
});

describe("where the tab goes", () => {
  const replace = vi.fn();
  const leaveFrom = (pathname: string) => {
    replace.mockClear();
    vi.stubGlobal("location", { reload, assign, replace, pathname });
    leaveForAnotherUser(A);
    return replace.mock.calls.length ? replace.mock.calls : reload.mock.calls.length ? "reload" : "nowhere";
  };

  it.each(["/", "/home", "/playlists", "/friends", "/disconnect"])("%s, which everyone has, is reloaded", (at) => {
    expect(leaveFrom(at)).toBe("reload");
  });

  // Reloaded as B, A's playlist was read with B's Spotify access and answered with an error note, and Rem's
  // two pages answered the bare 404, which has no line on it (review of lane 0780).
  it.each(["/playlists/37i9dQZF1DX", "/friends/userCuserCus/compare", "/admin/requests", "/usage"])("%s is A's own: the tab goes Home, and the line is due there", (at) => {
    expect(leaveFrom(at)).toEqual([["/home"]]);
    expect(reload).not.toHaveBeenCalled();
    expect(takeSwitched()).toBe(true);
  });
});

describe("the one line", () => {
  it("is due once on the page after the reload", () => {
    expect(takeSwitched()).toBe(false);
    leaveForAnotherUser(A);
    expect(takeSwitched()).toBe(true);
    expect(takeSwitched()).toBe(false);
  });

  it("is dropped when that page came more than 30 s later", () => {
    leaveForAnotherUser(A);
    expect(takeSwitched(Date.now() + 31_000)).toBe(false);
    expect(takeSwitched()).toBe(false);
  });
});
