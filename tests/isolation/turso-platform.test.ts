// The two Platform API clients the deletion job runs over (src/lib/turso-platform.ts in the runtime,
// scripts/turso-mac.mjs from the Mac; PLAN.md §12.3, §12.5): each destroys a friend's lb-u-<uid> and a
// restore's lb-u-<uid>-r<N>, nothing looser, refusing before any call; each lists every database's
// name for the job to pick the departing uid's out of.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runtimeDeletionDeps } from "@/lib/deletion-runtime";
import { destroyUserDatabase, listDatabaseNames } from "@/lib/turso-platform";
// @ts-expect-error -- plain-Node script with no type declarations
import { platform } from "../../scripts/turso-mac.mjs";

const B = "bbbbbbbbbbbb";
const TAKEN = [`lb-u-${B}`, `lb-u-${B}-r1`, `lb-u-${B}-r42`, `lb-u-${B}-r999`];
const REFUSED = [
  "lazyboy",
  "lazyboy-app",
  "lazy-boy",
  "lazyboy-r1",
  `lb-u-${B}-r1000`,
  `lb-u-${B}-r`,
  `lb-u-${B}-rx`,
  `lb-u-${B}-r1-old`,
  `lb-u-${B}-r1\n`,
  `lb-u-${B}x`,
  "lb-u-bbbbbbbbbbb",
  "lb-u-BBBBBBBBBBBB",
  `x-lb-u-${B}`,
];

let calls: string[];
const fakeFetch = async (url: string | URL, init?: RequestInit) => {
  const p = String(url).replace("https://api.turso.tech/v1/organizations/remtbkv", "");
  calls.push(`${init?.method ?? "GET"} ${p}`);
  if ((init?.method ?? "GET") === "GET" && p === "/databases") return Response.json({ databases: [{ Name: "lazyboy", group: "default" }, { Name: `lb-u-${B}-r1`, group: "default" }] });
  if (init?.method === "DELETE") return Response.json({ database: p.slice("/databases/".length) });
  return Response.json({ error: "unscripted" }, { status: 500 });
};

beforeEach(() => {
  calls = [];
  vi.stubEnv("TURSO_PLATFORM_TOKEN", "platform-test");
  vi.stubEnv("TURSO_ORG", "remtbkv");
  vi.stubGlobal("fetch", fakeFetch);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const mac = () => platform({ env: {}, platformToken: () => "platform-test", fetch: fakeFetch });

describe("the runtime's client (turso-platform.ts)", () => {
  it("destroys lb-u-<uid> and a restore's lb-u-<uid>-r<N>", async () => {
    for (const name of TAKEN) await destroyUserDatabase(name);
    expect(calls).toEqual(TAKEN.map((n) => `DELETE /databases/${n}`));
  });

  it("refuses every other name before any call", async () => {
    for (const name of REFUSED) await expect(destroyUserDatabase(name), JSON.stringify(name)).rejects.toThrow(/only a friend's/);
    expect(calls).toEqual([]);
  });

  it("lists every database's name", async () => {
    expect(await listDatabaseNames()).toEqual(["lazyboy", `lb-u-${B}-r1`]);
    expect(calls).toEqual(["GET /databases"]);
  });

  it("is what the runtime's deletion job lists and destroys through", async () => {
    const d = runtimeDeletionDeps();
    expect(await d.databases()).toEqual(["lazyboy", `lb-u-${B}-r1`]);
    await d.destroy(`lb-u-${B}-r1`);
    expect(calls).toEqual(["GET /databases", `DELETE /databases/lb-u-${B}-r1`]);
  });
});

describe("the Mac's client (turso-mac.mjs)", () => {
  it("destroys lb-u-<uid> and a restore's lb-u-<uid>-r<N>", async () => {
    for (const name of TAKEN) await mac().destroy(name);
    expect(calls).toEqual(TAKEN.map((n) => `DELETE /databases/${n}`));
  });

  it("refuses every other name before any call", async () => {
    for (const name of REFUSED) await expect(mac().destroy(name), JSON.stringify(name)).rejects.toThrow(/only a friend's/);
    expect(calls).toEqual([]);
  });

  it("lists every database's name", async () => {
    expect(await mac().names()).toEqual(["lazyboy", `lb-u-${B}-r1`]);
    expect(calls).toEqual(["GET /databases"]);
  });
});
