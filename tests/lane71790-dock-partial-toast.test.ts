// Lane 71790, finding 71785-1, the dock half (wording pending Rem): a Save queue walk cut short
// answered like a whole save, and the toast read `Saved to "<name>"`. With the action's partial
// flag, the toast says how many songs were saved and that the rest are still queued. Known answers:
// - { name: "Saved queue — x", count: 2, partial: true } → the partial sentence with 2;
// - { name: "Saved queue — y", count: 5 } → `Saved to "Saved queue — y"`, as before.
import { describe, expect, it, vi } from "vitest";

vi.mock("@/app/(app)/actions", () => ({}));

describe("71785-1: the dock's Save queue toast", () => {
  it("a partial save names the count and the songs still queued", async () => {
    const { queueSavedText } = await import("@/app/(app)/home/dock");
    expect(queueSavedText({ name: "Saved queue — x", count: 2, partial: true })).toBe(
      'Saved the first 2 songs to "Saved queue — x". The rest are still in your queue.',
    );
  });

  it("a whole save reads as before", async () => {
    const { queueSavedText } = await import("@/app/(app)/home/dock");
    expect(queueSavedText({ name: "Saved queue — y", count: 5 })).toBe('Saved to "Saved queue — y"');
  });
});
