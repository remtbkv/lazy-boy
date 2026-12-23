// The friend link's consent rule (docs/FRIENDS.md §2), pure: no store, no network. app-db.ts runs
// each move as one statement whose WHERE clause is this rule, so two racing requests cannot both win;
// tests/friends-links.test.ts holds every cell.

/** A pair's row: none (null), pending (one of them entered the other's code), or linked. */
export type LinkState = { state: "pending" | "linked"; asker: string } | null;
export type LinkOp = "redeem" | "accept" | "decline" | "cancel" | "unlink";
export type LinkRefusal = "self" | "exists" | "none" | "not-pending" | "own-request" | "not-asker" | "not-linked";

/** One move by `actor` on the pair (actor, other). Only a linked pair sees or acts on each other. */
export function linkStep(
  cur: LinkState,
  actor: string,
  other: string,
  op: LinkOp,
): { ok: true; next: LinkState } | { ok: false; why: LinkRefusal } {
  if (actor === other) return { ok: false, why: "self" };
  if (op === "redeem") return cur ? { ok: false, why: "exists" } : { ok: true, next: { state: "pending", asker: actor } };
  if (!cur) return { ok: false, why: "none" };
  switch (op) {
    case "accept":
    case "decline":
      if (cur.state !== "pending") return { ok: false, why: "not-pending" };
      if (cur.asker === actor) return { ok: false, why: "own-request" };
      return { ok: true, next: op === "accept" ? { state: "linked", asker: cur.asker } : null };
    case "cancel":
      if (cur.state !== "pending") return { ok: false, why: "not-pending" };
      if (cur.asker !== actor) return { ok: false, why: "not-asker" };
      return { ok: true, next: null };
    case "unlink":
      return cur.state === "linked" ? { ok: true, next: null } : { ok: false, why: "not-linked" };
  }
}

// ── Codes ──────────────────────────────────────────────────────────────────────────────
// Crockford base32: no I, L, O or U, so a code read aloud or typed from a photo has one reading.
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const CODE_LENGTH = 10;
/** A made code lasts this long, unused. */
export const CODE_TTL_MS = 24 * 3_600_000;

/** A code from 10 random bytes (5 bits each, 50 bits in all). */
export function codeFrom(bytes: Uint8Array): string {
  if (bytes.length < CODE_LENGTH) throw new Error("friend code: 10 random bytes");
  let out = "";
  for (let i = 0; i < CODE_LENGTH; i++) out += ALPHABET[bytes[i] & 31];
  return out;
}

export const isCodeShape = (s: string): boolean => new RegExp(`^[${ALPHABET}]{${CODE_LENGTH}}$`).test(s);

/** What a person typed, as a code: case, spaces and dashes dropped, O read as 0 and I or L as 1.
 *  Null when it cannot be a code. */
export function normalizeCode(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const s = input.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  return isCodeShape(s) ? s : null;
}

// ── Names ──────────────────────────────────────────────────────────────────────────────
const UNPRINTABLE = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;
export const NAME_MAX = 40;

/** The name a person types for their friends to see: trimmed, unprintables dropped, at most 40
 *  characters; null when nothing is left. */
export function friendName(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const s = [...input.replace(UNPRINTABLE, "").trim()].slice(0, NAME_MAX).join("").trim();
  return s ? s : null;
}
