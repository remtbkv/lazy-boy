// The app-wide budget mode as a hot path reads it: the stored key through db.ts's 10-minute
// memo, and normal when nothing is stored, or when the store cannot say and this process has no
// memo (the path's own reads fail on the same outage; the mode must not add a second failure). A
// failed read with a memo answers the memo's mode, freeze included, for 10 more minutes, renewed
// by each failed read, so a process keeps it through an outage of any length.
import "server-only";
import { getBudgetMode } from "@/lib/db";
import type { Mode } from "@/lib/budget/modes";

export async function currentMode(): Promise<Mode> {
  try {
    return (await getBudgetMode()) ?? "normal";
  } catch {
    return "normal";
  }
}
