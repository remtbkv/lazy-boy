// Lane 71246, finding 71246-3. 9d8ed26c's header for /api/playlists/sync (route.ts:6-8): it "returns
// its id immediately, or the reason it skipped (rate-limited, fresh, frozen)", and the skips'
// source says what kind of answer that is, src/lib/playlists-sync.ts:54-55 "Skips are ordinary
// answers, not errors — a 500 here reads as breakage in every console." Lane 70162's control case
// reads the skip's body only, so mutant s3 (route.ts:15 answering the skip with status 503) passes
// every test; the client's kick (components/playlists-sync.tsx:96) would then log a failed POST on
// every stale-store visit inside a cooldown. Each of the header's three skip answers is a 200 with
// its reason. Mocks as in tests/lane70162-playlists-sync-route-pins.test.ts.
// Landed by lane 71288 for finding 71246-3.
import { describe, expect, it, vi } from "vitest";
import { pagePost } from "./page-user";

const state = vi.hoisted(() => ({
  after: [] as unknown[],
  start: (async () => ({ taskId: "task-1" })) as () => Promise<{ taskId?: string; skipped?: string }>,
}));

vi.mock("@/lib/auth", () => ({
  auth: async () => ({ user: {}, uid: "aaaaaaaaaaaa", admin: true }),
}));
vi.mock("next/server", () => ({
  after: (task: unknown) => {
    state.after.push(task);
  },
}));
vi.mock("@/lib/playlists-sync", () => ({ startLibrarySync: () => state.start() }));
vi.mock("@/lib/tasks/registry", () => ({ taskDone: () => new Promise<void>(() => {}) }));

const { POST } = await import("@/app/api/playlists/sync/route");

describe("/api/playlists/sync skip answers (lane 71246)", () => {
  it.each(["rate-limited", "fresh", "frozen"])("71246-3: a %s skip is an ordinary 200 answer naming its reason", async (reason) => {
    state.after = [];
    state.start = async () => ({ skipped: reason });
    const res = await POST(pagePost("/api/playlists/sync", "aaaaaaaaaaaa"));
    expect({ status: res.status, ok: res.ok, body: await res.json(), after: state.after.length }).toEqual({
      status: 200,
      ok: true,
      body: { ok: true, skipped: reason },
      after: 0,
    });
  });
});
