// Lane 8339, finding 8319-1 (lane 8319's review of 9e4edc6): the sign-out form (src/app/(app)/chrome.tsx,
// its onSubmit) runs clearThisBrowser(uid) and clearStored(idbKV(uid)). clearStored's kv.clear() opens
// `lb-search@<uid>` synchronously (search-cache.ts openDb, indexedDB.open(name, 1), which creates the object
// store on upgrade), and since 9e4edc6 clearThisBrowser deletes that name synchronously too. IndexedDB runs
// the open and delete requests for one name in the order they were made, so the database is left behind
// when the open comes last. The form called clearThisBrowser first, so on a browser with databases() an
// empty `lb-search@<uid>` stayed after sign-out.
// The form is a client component, so the test reads its onSubmit from the source and replays its two calls
// in that order with the real lib functions, against a fake that records the requests and replays them as
// that queue.
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearThisBrowser, userStorageName } from "@/lib/user-storage";
import { clearStored, idbKV } from "@/lib/search-cache";

const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const settle = () => new Promise((r) => setTimeout(r, 0));
const empty = () => ({ length: 0, key: () => null, removeItem: () => {} });

function queuedIndexedDB(names: string[]) {
  const log: [op: "open" | "delete", name: string][] = [];
  return {
    log,
    // End state of one name: replay its requests in order (open creates, delete removes).
    exists(name: string) {
      let live = names.includes(name);
      for (const [op, n] of log) if (n === name) live = op === "open";
      return live;
    },
    open: (n: string) => {
      log.push(["open", n]);
      return {} as IDBOpenDBRequest;
    },
    deleteDatabase: (n: string) => {
      log.push(["delete", n]);
      return {} as IDBOpenDBRequest;
    },
    databases: () => Promise.resolve(names.map((name) => ({ name }))),
  };
}

// The sign-out form's two calls, in chrome.tsx's order.
function signOutFormCalls(): string[] {
  const src = fs.readFileSync(path.resolve(__dirname, "..", "src/app/(app)/chrome.tsx"), "utf8");
  const body = src.match(/await logout\(data\)[\s\S]*?\}\}\s*onSubmit=\{\(\) => \{([\s\S]*?)\}\}/)?.[1] ?? "";
  return [...body.matchAll(/clearThisBrowser\(uid\)|clearStored\(idbKV\(uid\)\)/g)].map((m) => m[0]);
}

function runSignOutForm(uid: string) {
  for (const call of signOutFormCalls()) {
    if (call === "clearThisBrowser(uid)") clearThisBrowser(uid);
    else void clearStored(idbKV(uid));
  }
}

function stubBrowser(idb: ReturnType<typeof queuedIndexedDB>) {
  vi.stubGlobal("indexedDB", idb);
  vi.stubGlobal("localStorage", empty());
  vi.stubGlobal("sessionStorage", empty());
}

// clearStored sets search-cache.ts's module-level `ended` for the rest of the process, so only the first
// sign-out in this file issues an open; the delete-last case must run first (71104-1).
describe("8319-1: the sign-out form leaves no lb-search@<uid> database behind", { shuffle: false }, () => {
  afterEach(() => vi.unstubAllGlobals());

  it("the form makes both calls", () => {
    expect([...signOutFormCalls()].sort()).toEqual(["clearStored(idbKV(uid))", "clearThisBrowser(uid)"]);
  });

  it("on a browser with databases(): the last request on the page user's name is a delete", async () => {
    const own = userStorageName(A, "lb-search");
    const idb = queuedIndexedDB(["lb-search", own]);
    stubBrowser(idb);
    runSignOutForm(A);
    await settle();
    expect(idb.log.filter(([, n]) => n === own)).toContainEqual(["open", own]);
    expect(idb.exists(own)).toBe(false);
  });

  it("control: the bare lb-search and another user's database are still deleted", async () => {
    const other = userStorageName(B, "lb-search");
    const idb = queuedIndexedDB(["lb-search", userStorageName(A, "lb-search"), other]);
    stubBrowser(idb);
    runSignOutForm(A);
    await settle();
    expect(idb.exists("lb-search")).toBe(false);
    expect(idb.exists(other)).toBe(false);
    expect(idb.log).toContainEqual(["delete", other]);
  });
});
