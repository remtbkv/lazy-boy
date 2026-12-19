// Lane 71712 finding 8: two deletion runs for one uid overlap (Disconnect's after() retry, the
// daily run, user.mjs --remove from the Mac). A slow run that read "no telemetry mark" sets the
// mark after the other run finished and dropped it. When the slow run's clock is behind (the Mac
// against the runtime), it then answers `pending: window`, every later run answers `done` at the
// `deleted` row, and `deleted_telemetry:<uid>` stays in app_meta after the row is swept.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LEASE_WINDOW_MS, runDeletion } from "@/lib/deletion";
import { appendLifecycle, deleteUserTelemetry } from "@/lib/telemetry-lifecycle";
import { seedUser } from "./isolation/harness";
import { world, type World } from "./lane71720-world";

const A = "aaaaaaaaaaaa";
const B = "bbbbbbbbbbbb";
const T0 = Date.UTC(2026, 11, 20, 9, 0);
let w: World;

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  w = await world(T0);
  await seedUser(w.db.raw(), { uid: A, status: "active", admin: true });
  // Step 1 ran at T0 and its destroy failed, so no telemetry mark exists yet.
  await seedUser(w.db.raw(), { uid: B, status: "deleting", statusAt: T0 });
  await w.userFile(`lb-u-${B}`, B);
});
afterEach(() => {
  w.close();
  vi.restoreAllMocks();
});

const marks = async () => (await w.q("SELECT key FROM app_meta WHERE key LIKE 'deleted_telemetry:%'")).map((r) => r.key);

for (const skewMs of [0, 3_000]) {
  it(`leaves no telemetry mark when the slow run's clock is ${skewMs} ms behind`, async () => {
    const at = T0 + LEASE_WINDOW_MS + 2_000;
    const fast = w.deps({ now: () => at });
    const slow = w.deps({
      now: () => at - skewMs,
      telemetry: {
        // The other run finishes while this one is in its telemetry step.
        deleteUser: async (uid) => {
          expect(await runDeletion(B, fast)).toEqual({ kind: "done" });
          await deleteUserTelemetry(uid);
        },
        appendLifecycle,
      },
    });
    await runDeletion(B, slow);
    expect((await w.q("SELECT status FROM users WHERE uid = :u", { u: B }))[0].status).toBe("deleted");
    expect(await runDeletion(B, w.deps({ now: () => at + 86_400_000 }))).toEqual({ kind: "done" });
    expect(await marks()).toEqual([]);
  });
}
