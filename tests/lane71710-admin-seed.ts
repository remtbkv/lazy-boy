// Lane 71710 (converge/final): what main's cron-route tests need from production's app database
// before its routes run for the owner. Production's daily and health routes reach the owner's store
// through the admin's users row (identity-read.ts adminStore) and stamp app_meta.daily_at, which
// makes a second daily run the same UTC day a no-op. seedAdmin() writes the admin's row, a token row
// and a recent step (tests/isolation/health.test.ts ownerApp), and clears the daily stamp and lock.
import { createClient } from "@libsql/client";
import { appDatabaseUrl, getAppMeta } from "@/lib/app-db";
import { ownerUid } from "./owner-store";

export async function seedAdmin(): Promise<void> {
  await getAppMeta("schema_version"); // the first open creates the app database
  const app = createClient({ url: appDatabaseUrl(), intMode: "number" });
  try {
    for (const t of ["user_tokens", "sync_state", "users", "events"]) await app.execute(`DELETE FROM ${t}`);
    await app.execute("DELETE FROM app_meta WHERE key IN ('daily_at', 'lock:daily')");
    await app.execute({
      sql: `INSERT INTO users (uid, account_id, spotify_id, db_name, status, status_at, is_admin, session_epoch, invited_at)
            VALUES (?, 'acct', 'sp', 'lazyboy', 'active', 0, 1, 0, 0)`,
      args: [ownerUid()],
    });
    await app.execute({ sql: "INSERT INTO user_tokens (uid, blob, expires_at, granted_at) VALUES (?, 'v1.x', 0, 0)", args: [ownerUid()] });
    await app.execute({
      sql: "INSERT INTO sync_state (uid, state, next_probe_at, last_ok_at) VALUES (?, 'idle', 0, ?)",
      args: [ownerUid(), Date.now() - 2 * 60_000],
    });
  } finally {
    app.close();
  }
}
