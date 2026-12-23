// The approver's approval (lane 71775): what `invite.mjs --approve` does on the Mac (PLAN.md §12.1),
// run by the app once the Zenbook's approver has put the request's address on Spotify's User
// Management list, so no step waits on Rem's terminal. Reserve a place (a `provisioning` users row
// linked to the request, refused once SEATS people hold places), make the friend's database
// `lb-u-<uid>` with today's schema and its four meta keys, then mark the row `invited` and the
// request `approved`, and /join shows Connect. Each step is re-runnable: an approval that died
// part-way resumes on the same uid at the next POST, and the daily chores withdraw a reservation
// left 14 days (dailyCandidates' invitesExpired).
//
// The database is reached by STORE_URL_TEMPLATE, the rule db.ts's storeUrlFor() opens it by at the
// friend's first request. A `file:` template (dev, tests) needs no create; any other is created
// through Turso's Platform API (turso-platform.ts, TURSO_PLATFORM_TOKEN, Production only), so a
// Preview or dev deployment pointed at a remote template refuses with "TURSO_PLATFORM_TOKEN is unset".
import "server-only";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createClient, type Client } from "@libsql/client";
import { finishApproval, readApproval, reserveApproval, type RequestMove } from "@/lib/app-db";
import { isRequestState, nextRequestState } from "@/lib/request-states";
import { makeStoreFetch } from "@/lib/store-fetch";
import { ensureUserDatabase } from "@/lib/turso-platform";
import { USER_SCHEMA_STATEMENTS, userMetaStatement } from "@/lib/user-schema";

export type ProvisionDeps = {
  /** Make the database exist: Turso's Platform API, or nothing for a local file. */
  ensure(dbName: string): Promise<void>;
  /** A client on it, at the URL db.ts will open it at. */
  open(dbName: string): Client;
  /** A fresh store_epoch (PLAN.md §4.5). */
  epoch(): string;
};

export function runtimeProvisionDeps(env: Record<string, string | undefined> = process.env): ProvisionDeps {
  const template = env.STORE_URL_TEMPLATE;
  if (!template || !template.includes("{db}")) throw new Error("approve: STORE_URL_TEMPLATE is unset or has no {db}");
  const local = template.startsWith("file:");
  return {
    ensure: local ? async () => {} : ensureUserDatabase,
    open: (dbName) => {
      const url = template.replaceAll("{db}", dbName);
      if (local) fs.mkdirSync(path.dirname(url.slice("file:".length)), { recursive: true });
      return createClient({ url, authToken: local ? undefined : env.TURSO_AUTH_TOKEN, intMode: "number", fetch: makeStoreFetch() });
    },
    epoch: () => randomBytes(16).toString("hex"),
  };
}

/** `lb-u-<uid>` at today's version with the four keys, owned by `uid`, as invite.mjs makes it
 *  (71604-1's listened_ms step included, for a database an older build made). */
export async function provisionUserDatabase(uid: string, deps: ProvisionDeps): Promise<void> {
  const name = `lb-u-${uid}`;
  await deps.ensure(name);
  const c = deps.open(name);
  try {
    const plays = (await c.execute("PRAGMA table_info(plays)")).rows.map((r) => String(r.name));
    if (plays.length && !plays.includes("listened_ms")) await c.execute("ALTER TABLE plays ADD COLUMN listened_ms INTEGER");
    await c.batch([...USER_SCHEMA_STATEMENTS, userMetaStatement(uid, deps.epoch())], "write");
    const owner = (await c.execute("SELECT value FROM meta WHERE key = 'owner_uid'")).rows[0]?.value;
    if (owner !== uid) throw new Error(`${name} names owner ${String(owner)}, not ${uid}: refusing`);
  } finally {
    c.close();
  }
}

/** The approve action: allowlisted -> approved, provisioning on the way. A repeat on an approved
 *  request answers it unchanged; "full" leaves the request allowlisted. */
export async function approveRequest(id: string, now: number, deps: () => ProvisionDeps = runtimeProvisionDeps): Promise<RequestMove> {
  const r = await readApproval(id);
  if (!r) return { kind: "missing" };
  if (!isRequestState(r.status)) return { kind: "illegal", state: r.status };
  const m = nextRequestState(r.status, "approve");
  if (m.kind === "repeat") return { kind: "repeat", state: "approved" };
  if (m.kind === "illegal") return { kind: "illegal", state: r.status };

  let uid = r.uid;
  if (uid && r.userStatus !== "provisioning" && r.userStatus !== "invited") {
    throw new Error(`request ${id}'s reserved uid ${uid} is ${r.userStatus ?? "gone"}`);
  }
  if (!uid) {
    const res = await reserveApproval(id, now);
    if (res.kind === "full") return { kind: "full", state: "allowlisted" };
    if (res.kind === "moved") {
      const again = await readApproval(id);
      if (!again) return { kind: "missing" };
      if (again.status === "approved") return { kind: "repeat", state: "approved" };
      // Still allowlisted: another approval reserved it first and is provisioning now. Not an
      // illegal move; the caller retries (500) and finds it approved, or resumes it.
      if (again.status === "allowlisted") throw new Error(`request ${id}: another approval holds it`);
      return { kind: "illegal", state: again.status };
    }
    uid = res.uid;
  }
  await provisionUserDatabase(uid, deps());
  if (await finishApproval(id, uid, now)) return { kind: "moved", state: "approved" };
  const after = await readApproval(id);
  if (after?.status === "approved") return { kind: "repeat", state: "approved" };
  throw new Error(`request ${id} could not be marked approved`);
}
