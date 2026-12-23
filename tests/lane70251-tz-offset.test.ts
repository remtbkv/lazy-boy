// Lane 70251 (finding 70210-6): src/lib/tz.ts was reached by tests only with no tzoffset cookie
// and no stored offset, so lane 70210's 7 hand mutants all survived: the cookie's sign, the cookie
// name, either clamp edge, the failed meta read's `.catch`, the `?? 0` default and the `await`.
// Ported from the audit's lane70210-tz-offset.test.ts, one case per behavior. The cookie jar and
// the store are stubs; no store opens.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UserStore } from "@/lib/db";

const jar = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined) }),
}));

const { tzOffsetMinutes } = await import("@/lib/tz");
const store = (stored: () => Promise<number | null>) => ({ getUserTzOffset: stored }) as unknown as UserStore;
const none = store(async () => null);

describe("tzOffsetMinutes", () => {
  beforeEach(() => jar.clear());

  // Control: no cookie and a stored offset. Every mutant above leaves this path's answer alone.
  it("control: no cookie, the stored offset (-240) is the answer", async () => {
    expect(await tzOffsetMinutes(store(async () => -240))).toBe(-240);
  });

  it("New York's cookie (-300) is -300, and it beats a stored offset", async () => {
    jar.set("tzoffset", "-300");
    expect(await tzOffsetMinutes(store(async () => 120))).toBe(-300);
  });

  it("UTC+14 (Kiribati, 840) is kept", async () => {
    jar.set("tzoffset", "840");
    expect(await tzOffsetMinutes(none)).toBe(840);
  });

  it("a cookie past UTC-12 (-800) is clamped to -720", async () => {
    jar.set("tzoffset", "-800");
    expect(await tzOffsetMinutes(none)).toBe(-720);
  });

  it("no cookie and no stored offset is 0 (UTC)", async () => {
    expect(await tzOffsetMinutes(none)).toBe(0);
  });

  it("no cookie and a failed store read is 0, not a throw", async () => {
    expect(await tzOffsetMinutes(store(async () => Promise.reject(new Error("store down"))))).toBe(0);
  });
});
