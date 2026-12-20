// Lane 71762 (from lane 71716, rehearsal/71716-five-users dc614080, on the P2/P3 port line fix/71730-port): the
// environment, set before any app module loads (each lane71762 test file imports this first). One directory holds the app database, every friend's
// `lb-u-<uid>` file, Rem's `lazyboy` (TURSO_DATABASE_URL) and the telemetry store in its own file. Nothing here reaches a real store, Spotify, Turso or Vercel.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export const DIR = mkdtempSync(path.join(tmpdir(), "lb71762-"));

process.env.AUTH_SECRET = "lane71762-AUTH_SECRET-0123456789abcdef0123";
process.env.CRON_SECRET = "lane71762-cron-zenbook";
process.env.CRON_SECRET_EXT = "lane71762-cron-ext";
process.env.SPOTIFY_CLIENT_ID = "lane71762-client";
process.env.SPOTIFY_CLIENT_SECRET = "lane71762-secret";
process.env.SPOTIFY_OWNER_ID = "rem-spotify";
process.env.OWNER_UID = "remremremrem";
process.env.NEXT_PUBLIC_BUILD_ID = "lane71762";
process.env.TOKEN_KEYS = `v1:${Buffer.alloc(32, 9).toString("base64")}`;
process.env.SIGNUPS = "invite";
process.env.TURSO_DATABASE_URL = `file:${path.join(DIR, "lazyboy.db")}`;
process.env.STORE_URL_TEMPLATE = `file:${DIR}/{db}.db`;
process.env.APP_DATABASE_URL = `file:${path.join(DIR, "app.db")}`;
// The runtime's Platform API calls go to the scripted Turso in lane71762-world.ts.
process.env.TURSO_PLATFORM_TOKEN = "lane71762-platform-token";
process.env.TURSO_ORG = "remtbkv";
delete process.env.TURSO_AUTH_TOKEN;
// The telemetry store in its own file, as production's is on its own host, so a user's store cost
// is not mixed with every user's api_log rows.
process.env.TELEMETRY_DATABASE_URL = `file:${path.join(DIR, "telemetry.db")}`;
delete process.env.AUTH_URL;
delete process.env.CRONJOB_API_KEY;
delete process.env.VERCEL_ENV;
