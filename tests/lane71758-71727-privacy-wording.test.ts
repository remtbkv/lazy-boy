// Lane 71758 (continued by 71830), lane 71727's table (Rem's brief, Dec 19, 4:55 AM), pending Rem:
// the /privacy sentences still false after the code fixes (rows 1, 4, 5 and row 2's sweeps), in
// the table's words as adjusted to the landed code. Row 1: log lines about deleting an account
// (daily-4a.ts, deletion-runtime.ts) or re-encrypting its tokens (token-rekey.ts) still name the
// uid; the sync's no longer do. Row 2: the deleted users row keeps both IDs and the dates up to
// five days, lifecycle_log the uid after. Row 3: the accounts database also holds sync_state and
// the events rows. Row 5: the purges run at each daily run while the deletion record lasts.
// Row 11: the Zenbook worker's disclosure.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PrivacyPage } from "@/app/(legal)/privacy/text";
import { copy, ESCAPED, unescape } from "./copy-text";

const page = renderToStaticMarkup(createElement(PrivacyPage)).replace(/<[^>]+>/g, "").replace(ESCAPED, unescape);

describe("71727: /privacy says what the landed code does", () => {
  it("row 1: no promise that no log line names an account", () => {
    expect(page).not.toContain("with no account's ID.");
    expect(page).toContain(copy("LG17"));
  });
  it("row 2: both IDs and the dates for five days, then the random ID on the deletion record", () => {
    expect(page).not.toContain("only your Spotify account ID with a note");
    expect(page).toContain(copy("LG38", { disconnect: copy("LG4"), page: "/disconnect", apps: "spotify.com/account/apps", email: "remtbkv@gmail.com" }));
  });
  it("row 3: the accounts database's sync schedule and dated notes", () => {
    expect(page).toContain(copy("LG25"));
  });
  it("row 5: purges at each daily run while the deletion record lasts", () => {
    expect(page).not.toContain("every day for five days after it");
    expect(page).toContain(copy("LG24"));
  });
  it("row 11: the home computer's background sync is disclosed", () => {
    expect(page).toContain(copy("LG27"));
  });
});
