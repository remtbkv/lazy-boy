// Lane 70202, mutants X1 and X2: every component test mocks "@/lib/toast", so nothing held the
// wrapper itself. Its one rule (toast.ts:3-6): each toast's id is its message, so the same
// message fired twice replaces the first instead of stacking, and success stays success.
// sonner is stubbed; no DOM.
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: { kind: string; message: string; opts: unknown }[] = [];
vi.mock("sonner", () => ({
  toast: {
    success: (message: string, opts?: unknown) => calls.push({ kind: "success", message, opts }),
    error: (message: string, opts?: unknown) => calls.push({ kind: "error", message, opts }),
  },
}));

const { toast } = await import("@/lib/toast");

beforeEach(() => {
  calls.length = 0;
});

describe("toast wrapper", () => {
  it("an error toast carries its message as its id, so a repeat replaces it", () => {
    toast.error("Couldn't reach the server — try again");
    toast.error("Couldn't reach the server — try again");
    expect(calls).toEqual([
      { kind: "error", message: "Couldn't reach the server — try again", opts: { id: "Couldn't reach the server — try again" } },
      { kind: "error", message: "Couldn't reach the server — try again", opts: { id: "Couldn't reach the server — try again" } },
    ]);
  });

  it("a success toast is a success toast with its message as its id", () => {
    toast.success("Saved");
    expect(calls).toEqual([{ kind: "success", message: "Saved", opts: { id: "Saved" } }]);
  });
});
