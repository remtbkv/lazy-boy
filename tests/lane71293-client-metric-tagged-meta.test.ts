// Lane 71373 (finding 71293-1, from lane 71293's mutant sample of db.ts). metrics-client.ts stores
// a row that has both a view and a meta as `pv:<view>|<rest>` (every nav-ms row, every js-error
// with a view). splitMeta answers that form at src/lib/db.ts:4072
// `return { pv: raw.slice(PV_TAG.length, bar), meta: raw.slice(bar + 1) };`, and no test read one
// back: that line replaced by `return null;` passed the full suite, while getClientLoadSpeed's
// `const { pv, meta } = splitMeta(...)` would throw on the first such row and /usage would lose
// its page speeds, opens and errors.
// The real recordClientMetrics and getClientLoadSpeed against the throwaway local file
// tests/setup.ts points the store at. No fetch, no Spotify, no network.
import { beforeEach, describe, expect, it } from "vitest";
import { getClientLoadSpeed, recordClientMetrics } from "@/lib/db";
import { resetStore } from "./adversarial/helpers";

beforeEach(async () => {
  await resetStore();
});

describe("71293-1: a client metric stored as pv:<view>|<rest> reads back split", () => {
  it("a js-error tagged with its view lists the bare message and counts against that open", async () => {
    await recordClientMetrics([
      { session: "s", page: "/home", event: "pageview", value: null, meta: "pv:v1" },
      { session: "s", page: "/home", event: "js-error", value: null, meta: "pv:v1|TypeError: boom" },
    ]);

    const { errors, opens } = await getClientLoadSpeed("aaaaaaaaaaaa");
    expect(errors.map((e) => e.message)).toEqual(["TypeError: boom"]);
    expect(opens.map((o) => [o.page, o.errors])).toEqual([["/home", 1]]);
  });
});
