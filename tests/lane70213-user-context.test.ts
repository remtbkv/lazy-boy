// Lane 70213 (hand mutants over the client shell). src/components/user-context.tsx carries the uid
// every per-user storage, channel and lock name is built from (userStorageName). Every test that
// reaches useUid mocks it with a fixed string, so nothing held that useUid refuses to answer with no
// provider above it: dropping the throw passed every test, and a component mounted outside the (app)
// layout would then build `lb-search@null`. Rendered with react-dom/server; no mocks. The uids are
// in the gate's shape (identity.ts UID_RE, /^[a-z2-7]{12}$/).
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { UserProvider, useUid } from "@/components/user-context";

function Show() {
  return createElement("b", null, useUid());
}

describe("70213: user-context carries the page user's uid", () => {
  it("control: useUid answers the provider's uid", () => {
    for (const uid of ["abcdefgh2345", "zz7777aa22bb"]) {
      expect(renderToStaticMarkup(createElement(UserProvider, { uid } as Parameters<typeof UserProvider>[0], createElement(Show)))).toBe(`<b>${uid}</b>`);
    }
  });

  it("outside the provider useUid throws rather than naming no one", () => {
    expect(() => renderToStaticMarkup(createElement(Show))).toThrow(/outside the \(app\) layout/);
  });
});
