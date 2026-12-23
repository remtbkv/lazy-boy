// Lane 70202, mutant L3: `if (code === undefined) return null;` in place of `if (!code)`
// (login-error.ts:4) passed the suite. /login?error= with an empty value (a hand-edited or
// truncated URL) would then greet the user with "Sign-in didn't complete (). Try again." on a
// sign-in that never failed. Pure.
import { describe, expect, it } from "vitest";
import { loginErrorMessage } from "@/lib/login-error";

describe("loginErrorMessage with an empty code", () => {
  it("says nothing", () => {
    expect(loginErrorMessage("")).toBeNull();
  });
});
