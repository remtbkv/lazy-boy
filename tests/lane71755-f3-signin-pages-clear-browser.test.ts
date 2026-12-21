// Lane 71755, finding 71737 F3: /join and /reconnect started a sign-in without clearing the
// browser's stores, so on a shared browser friend A's `lb-search@<uid>` IndexedDB database (their
// library and whole listening history) stayed readable to friend B, who signed in after A's
// session ended without that browser opening /login. Now both pages render ClearUserStorage, and
// the (app) shell's first effect deletes every user-data name that is not the page user's.
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";

// The components' effects, run as they render (no DOM here).
vi.mock("react", async (orig) => ({ ...(await orig<typeof import("react")>()), useEffect: (run: () => void) => run() }));
vi.mock("@/components/user-context", () => ({ useUid: () => "aaaaaaaaaaaa" }));

import { ClearOtherUsers } from "@/components/clear-other-users";
import { clearOtherUsersDatabases, clearOtherUsersStorage, userStorageName } from "@/lib/user-storage";

const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const ROOT = path.resolve(__dirname, "..");

function fakeStorage(init: Record<string, string>) {
  const m = new Map(Object.entries(init));
  return {
    get length() {
      return m.size;
    },
    key: (i: number) => [...m.keys()][i] ?? null,
    removeItem: (k: string) => void m.delete(k),
    keys: () => [...m.keys()].sort(),
  };
}

function tagsIn(rel: string): string[] {
  const sf = ts.createSourceFile(rel, readFileSync(path.join(ROOT, rel), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const tags: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isJsxSelfClosingElement(n)) tags.push(n.tagName.getText(sf));
    n.forEachChild(visit);
  };
  visit(sf);
  return tags;
}

afterEach(() => vi.unstubAllGlobals());

describe("71737 F3: every page a sign-in starts from clears this browser", () => {
  // Lane 72094: /join's view gave way to "/"'s sign-up screens (one Frame renders it for each).
  it.each(["src/app/(auth)/reconnect/page.tsx", "src/app/signup-screens.tsx"])("%s renders ClearUserStorage", (rel) => {
    expect(tagsIn(rel)).toContain("ClearUserStorage");
  });

  it("the (app) layout renders ClearOtherUsers inside the UserProvider", () => {
    const text = readFileSync(path.join(ROOT, "src/app/(app)/layout.tsx"), "utf8");
    expect(tagsIn("src/app/(app)/layout.tsx")).toContain("ClearOtherUsers");
    const provider = text.indexOf("<UserProvider");
    const end = text.indexOf("</UserProvider>");
    const at = text.indexOf("<ClearOtherUsers");
    expect(provider).toBeGreaterThan(-1);
    expect(at > provider && at < end).toBe(true);
  });
});

describe("71737 F3: the app shell keeps only the page user's stored data", () => {
  it("removes another user's keys and bare pre-Phase-1 names in both storages; keeps the page user's and device keys", () => {
    const local = fakeStorage({
      [userStorageName(A, "lb-nowplaying")]: "a",
      [userStorageName(B, "lb-nowplaying")]: "b",
      [userStorageName(A, "clean:active")]: "a",
      [userStorageName(B, "clean:active")]: "b",
      "lb-nowplaying": "bare",
      theme: "dark",
    });
    const session = fakeStorage({
      [userStorageName(A, "lb-days")]: "a",
      [userStorageName(B, "lb-days")]: "b",
      [userStorageName(A, "lb-ring:") + "https://i.scdn.co/image/1"]: "#fff",
      [userStorageName(B, "lb-ring:") + "https://i.scdn.co/image/1"]: "#000",
      "lb-ring:https://i.scdn.co/image/2": "#111",
    });
    const removed = clearOtherUsersStorage([local, session], A);
    expect(local.keys()).toEqual([userStorageName(A, "clean:active"), userStorageName(A, "lb-nowplaying"), "theme"].sort());
    expect(session.keys()).toEqual([userStorageName(A, "lb-days"), userStorageName(A, "lb-ring:") + "https://i.scdn.co/image/1"].sort());
    expect(removed).toHaveLength(6);
  });

  it("deletes another user's IndexedDB copy and the bare one, never the page user's", async () => {
    const live = new Set([userStorageName(A, "lb-search"), userStorageName(B, "lb-search"), "lb-search", "unrelated"]);
    const idb = { deleteDatabase: (n: string) => void live.delete(n), databases: async () => [...live].map((name) => ({ name })) };
    await clearOtherUsersDatabases(idb as unknown as Parameters<typeof clearOtherUsersDatabases>[0], A);
    expect([...live].sort()).toEqual([userStorageName(A, "lb-search"), "unrelated"].sort());
  });

  it("ClearOtherUsers runs it for the page's uid on mount", async () => {
    const live = new Set([userStorageName(A, "lb-search"), userStorageName(B, "lb-search")]);
    vi.stubGlobal("indexedDB", { deleteDatabase: (n: string) => void live.delete(n), databases: async () => [...live].map((name) => ({ name })) });
    const local = fakeStorage({ [userStorageName(A, "lb-nowplaying")]: "a", [userStorageName(B, "lb-nowplaying")]: "b" });
    const session = fakeStorage({ [userStorageName(B, "lb-days")]: "b" });
    vi.stubGlobal("localStorage", local);
    vi.stubGlobal("sessionStorage", session);

    ClearOtherUsers();
    await new Promise((r) => setTimeout(r, 0));

    expect([...live]).toEqual([userStorageName(A, "lb-search")]);
    expect(local.keys()).toEqual([userStorageName(A, "lb-nowplaying")]);
    expect(session.keys()).toEqual([]);
  });
});
