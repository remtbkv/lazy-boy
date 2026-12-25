// Lane 71032, finding 70992-7: zero listening time reads "0m". docs/design/directions/COMMON.md:162-163:
// durations "9h 47m", "17m", and "0m" for nothing (never "<1m" for zero). Ported from lane 70992's
// node:test file. A nonzero sub-minute total still reads "<1m", and 90 s still rounds to "2m".
// Pure function: no store, no network.
import { describe, expect, it } from "vitest";
import { formatListenTime } from "@/lib/format";
import { copy } from "./copy-text";

describe("lane 71032: formatListenTime for nothing", () => {
  it("zero listening time reads 0m", () => {
    expect(formatListenTime(0)).toBe(copy("SH52", { m: 0 }));
  });

  it("control: 1 ms reads <1m", () => {
    expect(formatListenTime(1)).toBe(copy("SH53"));
  });

  it("control: 90 s reads 2m, as before the fix", () => {
    expect(formatListenTime(90_000)).toBe(copy("SH52", { m: 2 }));
  });
});
