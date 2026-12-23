// Turso's Platform API in the runtime (docs/multi-user/PLAN.md §5.5, §12.3; decision 24): the
// deletion job's list of databases, its look at a user database's owner and its destroy, and the
// approver's create of a friend's database (lane 71775, approve-request.ts).
// TURSO_PLATFORM_TOKEN is Production only and read here and nowhere else in src/; unset (dev,
// Preview, tests), every call throws, so a deletion waits as `pending` and the daily chores retry
// it where the token exists.
// The owner read opens the database with the runtime's group token over the store fetch.
import "server-only";
import { createClient } from "@libsql/client";
import { readOwner } from "@/lib/deletion";
import { makeStoreFetch } from "@/lib/store-fetch";

const API = "https://api.turso.tech/v1";

function platformToken(): string {
  const t = process.env.TURSO_PLATFORM_TOKEN;
  if (!t) throw new Error("TURSO_PLATFORM_TOKEN is unset");
  return t;
}

const org = () => process.env.TURSO_ORG || "remtbkv";

async function call(method: "GET" | "DELETE" | "POST", p: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${API}/organizations/${org()}${p}`, {
    method,
    headers: { Authorization: `Bearer ${platformToken()}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  return { status: res.status, json: ((await res.json().catch(() => ({}))) ?? {}) as Record<string, unknown> };
}

/** The name of every database in the organization, in one answer (Turso documents no paging). An
 *  entry without its `Name` names no database, so it throws, as a failed list does. */
export async function listDatabaseNames(): Promise<string[]> {
  const r = await call("GET", "/databases");
  const dbs = r.json.databases;
  if (r.status !== 200 || !Array.isArray(dbs)) throw new Error(`platform: GET databases answered ${r.status}`);
  return dbs.map((d) => {
    const name = (d as { Name?: unknown } | null)?.Name;
    if (typeof name !== "string") throw new Error(`platform: GET databases answered an entry without a Name`);
    return name;
  });
}

/** `meta.owner_uid` of a user database, read as the Mac reads it (deletion.ts readOwner): "" for
 *  none; null when Turso has no database by that name. */
export async function userDatabaseOwner(dbName: string): Promise<string | null> {
  const r = await call("GET", `/databases/${encodeURIComponent(dbName)}`);
  if (r.status === 404) return null;
  const host = (r.json.database as { Hostname?: string } | undefined)?.Hostname;
  if (r.status !== 200 || !host) throw new Error(`platform: GET ${dbName} answered ${r.status}`);
  const c = createClient({ url: `https://${host}`, authToken: process.env.TURSO_AUTH_TOKEN, intMode: "number", fetch: makeStoreFetch() });
  try {
    return await readOwner((sql) => c.execute(sql));
  } finally {
    c.close();
  }
}

/** Create a friend's database in group `default` unless it exists (the approver's approval,
 *  approve-request.ts, as `invite.mjs --approve` does on the Mac). Only an `lb-u-<uid>` name. */
export async function ensureUserDatabase(dbName: string): Promise<void> {
  if (!/^lb-u-[a-z2-7]{12}$/.test(dbName)) throw new Error("platform: only a friend's lb-u-<uid> database is ever created");
  const got = await call("GET", `/databases/${encodeURIComponent(dbName)}`);
  if (got.status === 200) return;
  if (got.status !== 404) throw new Error(`platform: GET ${dbName} answered ${got.status}`);
  const made = await call("POST", "/databases", { name: dbName, group: "default" });
  if (made.status !== 200) throw new Error(`platform: create ${dbName} answered ${made.status}`);
}

/** The tick worker's store lease (/api/cron/lease, lane 71797): a full-access token for every
 *  database in the group (`default`, TURSO_GROUP to override), expiring after `expiration`. Turso
 *  cannot revoke one group token, so its expiry is the only end of it. */
export async function mintGroupToken(expiration = "2h"): Promise<string> {
  const group = encodeURIComponent(process.env.TURSO_GROUP || "default");
  const r = await call("POST", `/groups/${group}/auth/tokens?expiration=${encodeURIComponent(expiration)}&authorization=full-access`);
  if (r.status !== 200 || typeof r.json.jwt !== "string") throw new Error(`platform: group token answered ${r.status}`);
  return r.json.jwt;
}

/** Destroy a user database (§12.3 step 2): `lb-u-<uid>` or a restore's `lb-u-<uid>-r<N>` (§12.5).
 *  Already gone counts as done. */
export async function destroyUserDatabase(dbName: string): Promise<void> {
  if (!/^lb-u-[a-z2-7]{12}(-r[0-9]{1,3})?$/.test(dbName)) throw new Error("platform: only a friend's lb-u-<uid> database is ever destroyed");
  const r = await call("DELETE", `/databases/${encodeURIComponent(dbName)}`);
  if (r.status !== 200 && r.status !== 404) throw new Error(`platform: DELETE ${dbName} answered ${r.status}`);
}
