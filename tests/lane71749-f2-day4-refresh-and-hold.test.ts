// Lane 71749, finding 71736 F2: two refusals ten minutes apart were the whole case for a day-4
// deletion, and nothing could call it off. Lane 71749 added a refresh right before the deletion;
// lane 71808 removed it (Spotify's docs say not to retry a refresh after invalid_grant). Rem's
// hold stays: `user.mjs --hold <uid>` (app_meta deletion_hold:<uid>) keeps a
// friend off the day-4 list until `--unhold`.
import { mkdtempSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient, type Client } from "@libsql/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execDeletionStatements, getAppMeta } from "@/lib/app-db";
import { runPhase4aChores, type DailyDeps } from "@/lib/daily-4a";
import { runDeletion, type DeletionDeps } from "@/lib/deletion";
import { main as user } from "../scripts/user.mjs";
import { freshAppDb, seedUser } from "./isolation/harness";

const NOW = Date.UTC(2026, 11, 19, 9, 0);
const DAY = 86_400_000;
const A = "aaaaaaaaaaaa"; // the admin
const B = "bbbbbbbbbbbb"; // revoked three days ago: day 4
const C = "cccccccccccc"; // revoked three days ago too
let db: ReturnType<typeof freshAppDb>;
let clock: number;
let owners: Map<string, string>;
let destroyed: string[];
let calls: string[];
const q = async (sql: string, args: Record<string, string | number | null> = {}) => (await db.raw().execute({ sql, args })).rows;
const statusOf = async (uid: string) => (await q("SELECT status, status_at FROM users WHERE uid = :u", { u: uid }))[0];

function delDeps(): DeletionDeps {
  return {
    exec: execDeletionStatements,
    databases: async () => [...owners.keys()],
    async ownerOf(name) {
      calls.push(`owner:${name}`);
      return owners.get(name) ?? null;
    },
    async destroy(name) {
      owners.delete(name);
      destroyed.push(name);
    },
    telemetry: { deleteUser: async () => {}, appendLifecycle: async () => {} },
    now: () => clock,
    by: "test",
  };
}

function daily(): DailyDeps {
  return {
    now: () => NOW,
    deleteAccount: (uid: string, from?: string) => (calls.push(`delete:${uid}`), runDeletion(uid, delDeps(), from)),
    withdrawInvite: async () => ({ kind: "done" }),
    purgeDeparted: async () => {},
    reenableJobs: async () => "skipped",
    wait: async (ms) => {
      clock += ms;
    },
  };
}

beforeEach(async () => {
  db = freshAppDb();
  await getAppMeta("schema_version");
  vi.stubEnv("TOKEN_KEYS", `v1:${randomBytes(32).toString("base64")}`);
  vi.stubEnv("SIGNUPS", "invite");
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  clock = NOW;
  owners = new Map([
    [`lb-u-${B}`, B],
    [`lb-u-${C}`, C],
  ]);
  destroyed = [];
  calls = [];
  await seedUser(db.raw(), { uid: A, status: "active", admin: true });
  await seedUser(db.raw(), { uid: B, status: "revoked", statusAt: NOW - 3 * DAY });
});
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// Lane 71808 removed the describes "one more refresh right before a day-4 deletion" (5 cases),
// "recheckGrantWith's known answers" (1) and "through the real token core, app token store and
// Spotify's token endpoint (scripted)" (3): the refresh before the deletion is gone (Rem, Dec 19,
// 2:58 AM; tests/lane71808-no-retry-after-invalid-grant.test.ts covers its absence).
describe("71736 F2: Rem's hold", () => {
  it("a held friend is not deleted and not even asked about, and the reply says a hold stands", async () => {
    await q("INSERT INTO app_meta (key, value) VALUES (:k, '1')", { k: `deletion_hold:${B}` });
    const out = await runPhase4aChores(daily());
    expect(calls).toEqual([]);
    expect(destroyed).toEqual([]);
    expect(await statusOf(B)).toEqual({ status: "revoked", status_at: NOW - 3 * DAY });
    expect(out.deletions).toContain("day4 none held:hold");
  });

  it("a hold on another uid holds nobody else", async () => {
    await q("INSERT INTO app_meta (key, value) VALUES (:k, '1')", { k: `deletion_hold:${C}` });
    await runPhase4aChores(daily());
    expect(destroyed).toEqual([`lb-u-${B}`]);
  });

  describe("user.mjs --hold and --unhold", () => {
    let dir: string;
    let tele: Client;
    let logs: string[];
    const deps = () => ({
      env: { TELEMETRY_DATABASE_URL: `file:${path.join(dir, "telemetry.db")}` } as unknown as NodeJS.ProcessEnv,
      platformToken: () => "PLATFORM-SECRET",
      fetch: async (url: string) => {
        if (url.endsWith("/databases/lazyboy-app")) return Response.json({ database: { Name: "lazyboy-app", Hostname: "lazyboy-app-x.example" } });
        if (url.includes("/databases/lazyboy-app/auth/tokens")) return Response.json({ jwt: "jwt" });
        return Response.json({ error: "unscripted" }, { status: 500 });
      },
      open: (url: string) => createClient({ url: url.startsWith("file:") ? url : db.url, intMode: "number" }),
      log: (s: string) => void logs.push(s),
      now: () => NOW,
      randomBytes: (k: number) => Buffer.alloc(k, 1),
      sleep: async () => {},
    });
    beforeEach(() => {
      dir = mkdtempSync(path.join(tmpdir(), "lazyboy-71749-"));
      tele = createClient({ url: `file:${path.join(dir, "telemetry.db")}` });
      logs = [];
    });
    afterEach(() => {
      tele.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const holds = async () => (await q("SELECT key FROM app_meta WHERE key LIKE 'deletion_hold:%' ORDER BY key")).map((r) => String(r.key));

    it("--hold writes the key and the day-4 run keeps the friend; --unhold lifts it and the next run deletes; each one lifecycle line", async () => {
      expect(await user(["--hold", B], deps())).toBe(0);
      expect(await user(["--hold", B], deps())).toBe(0); // twice is once
      expect(await holds()).toEqual([`deletion_hold:${B}`]);
      await runPhase4aChores(daily());
      expect(destroyed).toEqual([]);
      expect(await user(["--unhold", B], deps())).toBe(0);
      expect(await holds()).toEqual([]);
      await runPhase4aChores(daily());
      expect(destroyed).toEqual([`lb-u-${B}`]);
      const life = (await tele.execute("SELECT uid, action, by FROM lifecycle_log ORDER BY id")).rows.map((r) => `${r.action}:${r.uid}:${r.by}`);
      expect(life).toEqual([`held:${B}:user.mjs`, `held:${B}:user.mjs`, `unheld:${B}:user.mjs`]);
      // The status is untouched by the hold itself.
      expect(logs[0]).toMatch(/revoked/);
    });

    it("refuses the admin and an unknown uid, writing nothing", async () => {
      await expect(user(["--hold", A], deps())).rejects.toThrow(/never the admin/);
      await expect(user(["--hold", "zzzzzzzzzzzz"], deps())).rejects.toThrow(/no user/);
      expect(await holds()).toEqual([]);
    });

    it("lane 71751 G3: a friend already deleting (or deleted) is refused with that reason, never 'held'", async () => {
      // The daily run retries every `deleting` user without reading a hold, so a hold then stops nothing.
      // Lane 71758, continued by 71830 (Rem, 5:55 AM).
      for (const status of ["deleting", "deleted"]) {
        await q("UPDATE users SET status = :s WHERE uid = :u", { s: status, u: B });
        await expect(user(["--hold", B], deps())).rejects.toThrow(/cannot stop/);
      }
      expect(await holds()).toEqual([]);
      expect(logs.filter((l) => l.includes("held")), "no line says held").toEqual([]);
      // --unhold stays open: it only lifts a key.
      expect(await user(["--unhold", B], deps())).toBe(0);
    });
  });
});
