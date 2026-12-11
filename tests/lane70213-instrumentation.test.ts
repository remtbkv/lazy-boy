// Lane 70213 (hand mutants over the client shell). src/instrumentation.ts's onRequestError is held
// by small-fixes-l1, lanes 8125, 8151 and 8181 for an error with a digest and a short message.
// Nothing holds the no-digest word, the 200-character clip, or that it waits for the write (so a
// rejected write is caught here, as its comment says, instead of going unhandled). Stubbed:
// recordClientMetrics. No store, fetch or Spotify.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = { session: string; page: string; event: string; value: number | null; meta: string };
const h = vi.hoisted(() => ({
  rows: [] as unknown[],
  answer: null as null | (() => unknown),
}));
vi.mock("@/lib/db", () => ({
  recordClientMetrics: (rows: unknown[]) => {
    h.rows.push(...rows);
    return h.answer ? h.answer() : Promise.resolve();
  },
}));

const { onRequestError } = await import("@/instrumentation");
const req = { path: "/playlists", method: "GET", headers: {} };
const ctx = { routerKind: "App Router", routePath: "/playlists", routeType: "render", revalidateReason: undefined } as never;

beforeEach(() => {
  h.rows = [];
  h.answer = null;
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
});
afterEach(() => vi.unstubAllEnvs());

describe("70213: instrumentation's server-error row", () => {
  it("an error with no digest is filed as `no-digest <message>`", async () => {
    await onRequestError(new Error("boom"), req, ctx);
    expect((h.rows as Row[]).map((r) => r.meta)).toEqual(["no-digest boom"]);
  });

  it("a long message is clipped to 200 characters", async () => {
    await onRequestError(Object.assign(new Error("x".repeat(500)), { digest: "d1" }), req, ctx);
    expect((h.rows as Row[])[0].meta).toBe(`d1 ${"x".repeat(197)}`);
  });

  it("it waits for the write, so a failing write is caught here and never left unhandled", async () => {
    let awaited = false;
    // A thenable: `await` calls its then; a fire-and-forget call never does.
    h.answer = () => ({
      then: (_ok: () => void, fail: (e: unknown) => void) => {
        awaited = true;
        fail(new Error("store down"));
      },
    });
    await expect(onRequestError(new Error("boom"), req, ctx)).resolves.toBeUndefined();
    expect(awaited).toBe(true);
  });
});
