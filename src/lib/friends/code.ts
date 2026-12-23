// A friend code's stored form (docs/FRIENDS.md §2): HMAC-SHA256 under a key HKDF derives from
// AUTH_SECRET for this purpose alone, as join-client.ts derives its key, so a leaked app database
// cannot be searched for a live code. Null without a secret: no code can be made or redeemed then.
import "server-only";
import { createHmac, hkdfSync, randomInt } from "node:crypto";
import { codeFrom } from "@/lib/friends/links";

export function friendCodeHash(code: string, secret = process.env.AUTH_SECRET): string | null {
  if (!secret) return null;
  const key = Buffer.from(hkdfSync("sha256", secret, "", "lazyboy:friend-code:v1", 32));
  return createHmac("sha256", key).update(code).digest("base64url");
}

/** A new code, shown once to its maker. */
export function newFriendCode(): string {
  return codeFrom(crypto.getRandomValues(new Uint8Array(10)));
}

/** The pending row's check number: four digits, leading zeros kept. */
export function newCheckNo(): string {
  return String(randomInt(0, 10_000)).padStart(4, "0");
}
