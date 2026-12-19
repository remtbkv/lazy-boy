// The two Platform API clients the deletion job runs over (src/lib/turso-platform.ts in the runtime,
// scripts/turso-mac.mjs from the Mac; PLAN.md §12.3, §12.5): each destroys a friend's lb-u-<uid> and a
// restore's lb-u-<uid>-r<N>, nothing looser, refusing before any call, and a DELETE Turso answers
// with anything but a 200 or a 404 throws; each lists every database's name for the job to pick the
// departing uid's out of, and a failed list throws; each looks a database up and reads its owner the
// same way (deletion.ts readOwner), and only a 404 is "no such database". The job's deps in each
// runner fail where these do.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runtimeDeletionDeps } from "@/lib/deletion-runtime";
import { destroyUserDatabase, listDatabaseNames, userDatabaseOwner } from "@/lib/turso-platform";
// @ts-expect-error -- plain-Node script with no type declarations
import { macDeletionDeps, platform } from "../../scripts/turso-mac.mjs";
import { expectDestroyFailsLoudly, expectDestroyRefusesOtherNames, expectListFailsLoudly, expectOwnerOfFailsLoudly, USERS_DB_NAMES } from "./harness";

// Both runners open a user database at https://<Hostname>. Here each host is a local file, the host
// `down.example` a client whose every statement fails, as a dropped connection does, and a host in
// `flaky` a client whose first statement fails, as one dropped request does.
const hosts = vi.hoisted(() => new Map<string, string>());
const flaky = vi.hoisted(() => new Set<string>());
vi.mock("@libsql/client", async (orig) => {
  const real = await orig<typeof import("@libsql/client")>();
  return {
    ...real,
    createClient: (cfg: Parameters<typeof real.createClient>[0]) => {
      if (!cfg.url.startsWith("https://")) return real.createClient(cfg);
      const host = cfg.url.slice("https://".length);
      if (host === "down.example") {
        return {
          execute: async () => {
            throw new Error("fetch failed");
          },
          close: () => {},
        };
      }
      if (flaky.has(host)) {
        const c = real.createClient({ url: hosts.get(host)!, intMode: "number" });
        let first = true;
        return {
          execute: async (stmt: Parameters<typeof c.execute>[0]) => {
            if (first) {
              first = false;
              throw new Error("fetch failed");
            }
            return c.execute(stmt);
          },
          close: () => c.close(),
        };
      }
      return real.createClient({ url: hosts.get(host)!, intMode: "number" });
    },
  };
});

const B = "bbbbbbbbbbbb";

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
// The Mac's client over whatever the global fetch is at the time of the call (the shared checks stub it).
const macViaGlobal = () => platform({ env: {}, platformToken: () => "platform-test", fetch: (u: string, i: RequestInit) => fetch(u, i) });

describe("the runtime's client (turso-platform.ts)", () => {
  it("destroys lb-u-<uid> and a restore's lb-u-<uid>-r<N>", async () => {
    for (const name of USERS_DB_NAMES) await destroyUserDatabase(name);
    expect(calls).toEqual(USERS_DB_NAMES.map((n) => `DELETE /databases/${n}`));
  });

  it("refuses every other name before any call", async () => {
    await expectDestroyRefusesOtherNames(destroyUserDatabase);
  });

  it("lists every database's name", async () => {
    expect(await listDatabaseNames()).toEqual(["lazyboy", `lb-u-${B}-r1`]);
    expect(calls).toEqual(["GET /databases"]);
  });

  it("a list Turso did not answer in full throws, whatever its body", async () => {
    await expectListFailsLoudly(listDatabaseNames);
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
    for (const name of USERS_DB_NAMES) await mac().destroy(name);
    expect(calls).toEqual(USERS_DB_NAMES.map((n) => `DELETE /databases/${n}`));
  });

  it("refuses every other name before any call", async () => {
    await expectDestroyRefusesOtherNames((name) => macViaGlobal().destroy(name));
  });

  it("lists every database's name", async () => {
    expect(await mac().names()).toEqual(["lazyboy", `lb-u-${B}-r1`]);
    expect(calls).toEqual(["GET /databases"]);
  });

  it("a list Turso did not answer in full throws, whatever its body", async () => {
    await expectListFailsLoudly(() => macViaGlobal().names());
  });
});

describe("the owner read, the same in both runners (deletion.ts readOwner)", () => {
  // Each database Turso knows, by name: its host, and how its file is made. lb-u-<B>-r4's host is
  // down; lb-u-<B>-r5 does not exist; lb-u-<B>-r6's first statement fails.
  const META = "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)";
  const made: Record<string, string[] | "down" | { flaky: string[] }> = {
    [`lb-u-${B}`]: [META, `INSERT INTO meta VALUES ('owner_uid', '${B}')`],
    [`lb-u-${B}-r1`]: [META, "INSERT INTO meta VALUES ('store_epoch', 'e1')"],
    [`lb-u-${B}-r2`]: [META, "INSERT INTO meta VALUES ('owner_uid', NULL)"],
    [`lb-u-${B}-r3`]: ["CREATE TABLE plays (played_at TEXT, track_id TEXT)"],
    [`lb-u-${B}-r4`]: "down",
    [`lb-u-${B}-r6`]: { flaky: [META, "INSERT INTO meta VALUES ('owner_uid', 'cccccccccccc')"] },
  };
  const expected: [string, string | null | Error][] = [
    [`lb-u-${B}`, B],
    [`lb-u-${B}-r1`, ""], // no owner_uid row: §12.5 deleted it from the original a restore replaced
    [`lb-u-${B}-r2`, ""], // a NULL owner_uid, the same
    [`lb-u-${B}-r3`, ""], // no meta table at all: a copy whose import failed
    [`lb-u-${B}-r4`, new Error("fetch failed")], // unreadable: not an answer, so the job waits
    [`lb-u-${B}-r6`, new Error("fetch failed")], // its meta table is there and the read failed: not "none" (someone else's copy)
    [`lb-u-${B}-r5`, null], // no such database
  ];
  let dir: string;
  const hostOf = (name: string) => (made[name] === "down" ? "down.example" : `${name}.example`);
  const turso = async (url: string | URL, init?: RequestInit) => {
    const p = String(url).replace("https://api.turso.tech/v1/organizations/remtbkv", "");
    const name = decodeURIComponent(/^\/databases\/([^/?]+)/.exec(p)?.[1] ?? "");
    if (!(name in made)) return Response.json({ error: "not found" }, { status: 404 });
    if (init?.method === "POST" && p.includes("/auth/tokens")) return Response.json({ jwt: `jwt-${name}` });
    return Response.json({ database: { Name: name, Hostname: hostOf(name) } });
  };

  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "lazyboy-owner-"));
    hosts.clear();
    flaky.clear();
    for (const [name, how] of Object.entries(made)) {
      if (how === "down") continue;
      const url = `file:${path.join(dir, `${name}.db`)}`;
      const c = createClient({ url });
      for (const s of Array.isArray(how) ? how : how.flaky) await c.execute(s);
      c.close();
      hosts.set(hostOf(name), url);
      if (!Array.isArray(how)) flaky.add(hostOf(name));
    }
    vi.stubGlobal("fetch", turso);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const runners: [string, (name: string) => Promise<string | null>][] = [
    ["runtime", userDatabaseOwner],
    ["runtime's deletion deps", (name) => runtimeDeletionDeps().ownerOf(name)],
    [
      "mac",
      (name) => {
        const deps = { env: {}, platformToken: () => "platform-test", fetch: turso, open: (url: string) => createClient({ url }) };
        return macDeletionDeps(deps, platform(deps), null, null, "test").ownerOf(name);
      },
    ],
  ];

  for (const [runner, ownerOf] of runners) {
    it(`${runner}: the value; "" for a missing, NULL or tableless owner; null for no database; a throw when unreadable`, async () => {
      for (const [name, want] of expected) {
        if (want instanceof Error) await expect(ownerOf(name), name).rejects.toThrow(want.message);
        else expect(await ownerOf(name), name).toBe(want);
      }
    });
  }
});

describe("the look up before the owner read, the same in both runners", () => {
  // Lane 0516: the Mac read a 200 that was not the database as "no such database", so the job passed
  // over the row's own lb-u-<uid>-r<N>, finished, and left it. Lane 0522: the table held 500, 503,
  // 401, a 502 and three 200s, for lb-u-<uid>-r1 alone, so a check reading a 403 or 429 as no
  // database went unseen.
  const macOwnerOf = (name: string) => {
    const deps = { env: {}, platformToken: () => "platform-test", fetch: (u: string, i: RequestInit) => fetch(u, i), open: (url: string) => createClient({ url }) };
    return macDeletionDeps(deps, platform(deps), null, null, "test").ownerOf(name);
  };
  it("runtime: only a 404 is no database; any other answer but the database throws, whatever its body, for lb-u-<uid> and lb-u-<uid>-r1", async () => {
    await expectOwnerOfFailsLoudly(userDatabaseOwner);
  });
  it("mac: the same", async () => {
    await expectOwnerOfFailsLoudly(macOwnerOf);
  });
});

describe("the destroy's answer, the same in both runners", () => {
  // Lane 0518: no test gave either destroy a failed DELETE, so a destroy that took any answer, or a 401
  // or 403, for "destroyed" went unseen, and the job finished with the database left. Lane 0520: the
  // table held four failing statuses, each with a JSON error, for lb-u-<uid> alone, so a check keyed
  // on the error body, one listing the failing statuses, or one skipping a restore's name went unseen.
  it("runtime: a 200 or a 404 resolves; any other answer throws, whatever its body, for lb-u-<uid> and lb-u-<uid>-r1", async () => {
    await expectDestroyFailsLoudly(destroyUserDatabase);
  });
  it("mac: the same", async () => {
    await expectDestroyFailsLoudly((name) => macViaGlobal().destroy(name));
  });
});

describe("the deletion job's deps fail where their clients do, in both runners", () => {
  // Lane 0518: the runtime's deps could wrap the owner read in a catch with no test seeing it; a
  // failed look up then read as "no such database", and the job left that database.
  const checks = async (d: { databases: () => Promise<string[]>; ownerOf: (n: string) => Promise<string | null>; destroy: (n: string) => Promise<void> }) => {
    await expectListFailsLoudly(() => d.databases());
    await expectOwnerOfFailsLoudly((name) => d.ownerOf(name));
    await expectDestroyFailsLoudly((name) => d.destroy(name));
  };
  it("runtime: the list, the owner read and the destroy", async () => {
    await checks(runtimeDeletionDeps());
  });
  it("mac: the same", async () => {
    await checks(macDeletionDeps({ env: {} }, macViaGlobal(), null, null, "test"));
  });
});
