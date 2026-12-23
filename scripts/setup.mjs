// One-time local setup: create .env.local from .env.example and generate AUTH_SECRET and
// OWNER_UID, so a new user only has to paste their Spotify Client ID + Secret and set
// SPOTIFY_OWNER_ID to their Spotify user id (unset on an empty store, every sign-in is refused:
// src/lib/owner.ts, finding 70429-12). Safe to re-run — it never overwrites an existing
// .env.local. Run with `npm run setup`.
import { existsSync, copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

const ENV = ".env.local";

if (existsSync(ENV)) {
  console.log(`${ENV} already exists — leaving it as-is.`);
} else {
  copyFileSync(".env.example", ENV);
  const secret = randomBytes(32).toString("base64");
  // The owner's uid, made the way src/lib/identity.ts newUid does (.env.example's one-liner);
  // an unset OWNER_UID refuses every sign-in. Filled only where the line is blank.
  const B32 = "abcdefghijklmnopqrstuvwxyz234567";
  const uid = [...randomBytes(12)].map((b) => B32[b & 31]).join("");
  const filled = readFileSync(ENV, "utf8")
    .replace(/^AUTH_SECRET=.*$/m, `AUTH_SECRET=${secret}`)
    .replace(/^OWNER_UID=$/m, `OWNER_UID=${uid}`);
  writeFileSync(ENV, filled);
  console.log(`Created ${ENV} with a generated AUTH_SECRET and OWNER_UID.`);
}

console.log(
  "\nNext: paste your Spotify Client ID + Secret into .env.local, and set SPOTIFY_OWNER_ID to\nyour Spotify user id, the last part of your profile URL (https://open.spotify.com/user/<id>).\nOnly that account may sign in; until it is set every sign-in is refused. Then run\n`npm run dev` and open http://127.0.0.1:3000.",
);
