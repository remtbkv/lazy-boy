// Lane 71758: the client kick's library scan takes the cron's claim first (lane 71750, 71735 row 7,
// app-db.ts claimKickRescan), which needs the user's leasable `users` row in the app database and
// moves sync_state.next_rescan_at. Tests that kick the owner's scan against the owner test store
// seed that row once and clear the queue row before each case, so each case starts unclaimed.
import { createClient } from "@libsql/client";
import { appDatabaseUrl, getAppMeta } from "@/lib/app-db";

export async function ownerKickReady(uid: string): Promise<void> {
  await getAppMeta("schema_version"); // opens and provisions the app database
  const c = createClient({ url: appDatabaseUrl(), intMode: "number" });
  try {
    await c.execute({
      sql: `INSERT OR IGNORE INTO users (uid, account_id, spotify_id, db_name, status, status_at, is_admin, session_epoch, invited_at)
            VALUES (:uid, :aid, :sid, 'lazyboy', 'active', 0, 1, 0, 0)`,
      args: { uid, aid: `acct-${uid}`, sid: `sp-${uid}` },
    });
    await c.execute({ sql: "DELETE FROM sync_state WHERE uid = :uid", args: { uid } });
  } finally {
    c.close();
  }
}
