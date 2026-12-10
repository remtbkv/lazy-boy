// One-time local setup: create .env.local from .env.example and generate AUTH_SECRET and
// OWNER_UID, so a new user only has to paste their Spotify Client ID + Secret. Safe to re-run
// — it never overwrites an existing .env.local. Run with `npm run setup`.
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
  "\nNext: paste your Spotify Client ID + Secret into .env.local (that's all you need for\nlocal use), then run `npm run dev` and open http://127.0.0.1:3000.",
);
