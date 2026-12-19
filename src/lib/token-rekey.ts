// The daily chore that finishes a token-key rotation (docs/multi-user/PLAN.md §5.3; finding
// 71736 F5): every `user_tokens` blob not under TOKEN_KEYS' first key is decrypted with the key
// its prefix names and written back under the first. A blob is otherwise rewritten only by a
// refresh or a sign-in, which a friend who is not leased (any status but active, or any friend
// while SIGNUPS=owner stands) never gets, so without this chore the old key could never be
// dropped without stranding them.
//
// It runs in the runtime, the one place that holds the key (security R9), from the daily chores
// (daily-chores.ts), so both of their callers run it. Each row is rewritten under that user's
// refresh lease (`lock:spotify_refresh:<uid>`, token-store-app.ts) and only over the blob read
// under it, so a refresh in flight keeps its write; a user whose lease is held is left for the
// next run. Rows of every status are rewritten, a disabled user's included: a row left under the
// old key keeps the key in use (token-keys.ts refuses a list without it) and keeps the health
// check red. `expires_at` and `granted_at` stay as they are.
//
// Cross-user by design: it reads uids, key ids and ciphertext, and its outcome is counts only.
// A uid appears only in the log line of a row that failed, never in the outcome.
import "server-only";
import {
  acquireAppLock,
  countTokenBlobsByKey,
  readTokenRow,
  rekeyTokensIfUnchanged,
  releaseAppLock,
  tokenUidsOffKey,
} from "@/lib/app-db";
import { decryptTokens, encryptTokens } from "@/lib/token-crypto";
import { tokenKeysReady } from "@/lib/token-keys";

const LEASE_MS = 30_000;

/** Re-encrypt every blob not under the first key; the outcome names how many moved, how many
 *  waited for a held lease or a row that changed under it, how many failed, and the rows by key
 *  after the run (`by key v2:3` when the rotation is finished). */
export async function rekeyTokens(): Promise<string> {
  const keys = await tokenKeysReady();
  const first = `${keys[0].id}.`;
  let rekeyed = 0;
  let busy = 0;
  let failed = 0;
  for (const uid of await tokenUidsOffKey(keys[0].id)) {
    const lock = `lock:spotify_refresh:${uid}`;
    let owner: string | null = null;
    try {
      owner = await acquireAppLock(lock, LEASE_MS);
      if (!owner) {
        busy++;
        continue;
      }
      // Read again under the lease: a refresh since the list may have written it under the
      // first key already, or a deletion or Log out removed it.
      const row = await readTokenRow(uid);
      if (!row || row.blob.startsWith(first)) continue;
      const blob = encryptTokens(keys, uid, decryptTokens(keys, uid, row.blob));
      if (await rekeyTokensIfUnchanged(uid, row.blob, blob)) rekeyed++;
      else busy++;
    } catch (e) {
      failed++;
      console.error(`[rekey] ${uid}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      if (owner) await releaseAppLock(lock, owner).catch(() => {});
    }
  }
  const byKey = Object.entries(await countTokenBlobsByKey())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, n]) => `${id || "-"}:${n}`)
    .join(",");
  return `rekeyed ${rekeyed}; busy ${busy}; failed ${failed}; by key ${byKey || "none"}`;
}
