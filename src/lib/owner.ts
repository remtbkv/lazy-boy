// Who may sign in. Phase 1 has one user: the jwt callback stamps every sign-in with OWNER_UID
// and writes the signing-in account's tokens over the owner's `spotify_tokens` row in Rem's
// database (`spotify_tokens_dev` outside production), and the cron harvests with whatever sits
// there — so a second account completing sign-in would hijack history capture and flip
// `me_id`. auth.ts's signIn callback asks this before Auth.js ever reaches the jwt callback.
import { forUser } from "@/lib/db";
import { phase1Owner } from "@/lib/identity";

// The owner is SPOTIFY_OWNER_ID (set in prod and .env.local). Unset, the stored `me_id` stands
// in; with neither there is no owner to match, so every sign-in is refused — fail closed (Rem,
// Dec 18, 2026, finding 70429-12). A store error throws, which Auth.js turns into AccessDenied —
// fail closed. With OWNER_UID unset there is no store to ask, so it refuses (auth.ts refuses
// before asking).
export async function isOwnerSignIn(profileId: string | undefined): Promise<boolean> {
  const admin = phase1Owner();
  if (!process.env.SPOTIFY_OWNER_ID && !admin) return false;
  const owner = process.env.SPOTIFY_OWNER_ID || (admin ? await forUser(admin).getMeId() : null);
  if (!owner) {
    console.error("[auth] SPOTIFY_OWNER_ID is unset and no me_id is stored: refusing sign-in");
    return false;
  }
  return profileId === owner;
}
