// Lane 71758 (continued by 71830), lane 71727's table (Rem's brief, Dec 19, 4:55 AM), pending Rem:
// the /privacy sentences still false after the code fixes (rows 1, 4, 5 and row 2's sweeps), in
// the table's words as adjusted to the landed code. Row 1: log lines about deleting an account
// (daily-4a.ts, deletion-runtime.ts) or re-encrypting its tokens (token-rekey.ts) still name the
// uid; the sync's no longer do. Row 2: the deleted users row keeps both IDs and the dates up to
// five days, lifecycle_log the uid after. Row 3: the accounts database also holds sync_state and
// the events rows. Row 5: the purges run at each daily run while the deletion record lasts.
// Row 11: the Zenbook worker's disclosure.
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// The page's text lives in the copy module, where an apostrophe is written as itself.
const page = readFileSync(path.join(__dirname, "../src/lib/copy/legal.ts"), "utf8").replace(/\s+/g, " ").replaceAll("'", "&apos;");

describe("71727: /privacy says what the landed code does", () => {
  it("row 1: no promise that no log line names an account", () => {
    expect(page).not.toContain("with no account&apos;s ID.");
    expect(page).toContain("A few log lines about deleting an account or re-encrypting its sign-in tokens also name your account&apos;s random ID");
  });
  it("row 2: both IDs and the dates for five days, then the random ID on the deletion record", () => {
    expect(page).not.toContain("keeps only your Spotify account ID with a note");
    expect(page).toContain("keeps your Spotify account ID and its own random ID for your account, with when you joined and when the account was deleted, for at most five days");
    expect(page).toContain("After that it keeps only the random ID, with no link to you, on a record of the deletion");
  });
  it("row 3: the accounts database's sync schedule and dated notes", () => {
    expect(page).toContain("your place in the sync schedule, and dated notes about your account, tagged with its random ID");
  });
  it("row 5: purges at each daily run while the deletion record lasts", () => {
    expect(page).not.toContain("every day for five days after it");
    expect(page).toContain("at each daily run until the deletion record goes (about four days)");
  });
  it("row 11: the home computer's background sync is disclosed", () => {
    expect(page).toContain("When Rem&apos;s home computer runs Lazy Boy&apos;s background sync");
    expect(page).toContain("it never holds your refresh token or the key that encrypts your tokens");
  });
});
